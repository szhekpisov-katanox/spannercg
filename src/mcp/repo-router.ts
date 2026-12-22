/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * RepoRouter — serves any repo indexed on the Spanner instance by NAME
 * (E3 / task #54, CUJ-B/C). Given a registry, it lists the served repos,
 * resolves a caller's short name to one of them, and opens a read-only
 * SpannerCG bound to that repo's graph database (no checkout required — bodies
 * come from the E3 stored content).
 *
 * Name resolution is lenient and never guesses (maintainer-approved):
 *   1. exact repo_id;
 *   2. unique partial (ends-with / contains) — "intellij" → "jetbrains/intellij";
 *   3. ambiguous → return the candidates, never pick.
 *
 * Handles are cached per repo and evicted when idle (multiplexed sessions make
 * each repo cheap; a hard ceiling bounds the worst case). Read-only by
 * construction: openAttachedFromConfig wires only the query layers.
 */

import * as os from 'os';
import * as path from 'path';
import type { CodeGraph } from '../index';
import type { RegistryBackendConfig, SpannerBackendConfig } from '../db/spanner-config';
import type { RegistryRepoRow, RegistryStore, SymbolLookup } from '../registry/registry-store';
import {
  formatSpannerBackendLabel,
  fromConnectionProfile,
  isOmniConfig,
  toConnectionProfile,
} from '../db/connection-profile';

/** The registry reads behind the cross-repo gRPC section. */
export type LinkRegistry = Pick<RegistryStore, 'getGrpcRows' | 'lookupSymbol' | 'close'>;

export interface RepoRouterDeps {
  listRepos?: () => Promise<RegistryRepoRow[]>;
  openGraph?: (cfg: SpannerBackendConfig, displayRoot: string) => Promise<CodeGraph>;
  openRegistry?: () => Promise<LinkRegistry>;
  /** Override the freshness TTL (ms) before `resolve()` re-queries the catalog
   *  for an already-open repo handle. Defaults to `SPANNERCG_REPO_RESOLVE_TTL_MS` (5,000ms). */
  resolveFreshnessTtlMs?: number;
}

export interface RepoInfo {
  repoId: string;
  graphDatabase: string;
  headSha: string | null;
  languages: string[] | null;
  updatedAt: string; // ISO commit timestamp
}

export type RepoResolution =
  | { ok: true; repo: RepoInfo }
  | { ok: false; reason: 'unknown'; candidates: RepoInfo[] }
  | { ok: false; reason: 'ambiguous'; candidates: RepoInfo[] };

/**
 * Pure name → repo resolution over a known repo list. Exposed for direct
 * testing without a registry.
 */
export function resolveRepoName(name: string, repos: RepoInfo[]): RepoResolution {
  const want = name.trim();
  if (!want) return { ok: false, reason: 'unknown', candidates: repos };

  // 1. exact repo_id
  const exact = repos.find((r) => r.repoId === want);
  if (exact) return { ok: true, repo: exact };

  // Case-insensitive comparisons for the partial matches.
  const lw = want.toLowerCase();
  const exactCi = repos.filter((r) => r.repoId.toLowerCase() === lw);
  if (exactCi.length === 1) return { ok: true, repo: exactCi[0]! };

  // 2. unique partial: prefer a segment/suffix match, then a contains match.
  //    "intellij" → "jetbrains/intellij-community" via last-segment/suffix.
  const seg = repos.filter((r) => {
    const id = r.repoId.toLowerCase();
    const last = id.split('/').pop() ?? id;
    return last === lw || last.startsWith(lw) || id.endsWith('/' + lw);
  });
  if (seg.length === 1) return { ok: true, repo: seg[0]! };
  if (seg.length > 1) return { ok: false, reason: 'ambiguous', candidates: seg };

  const contains = repos.filter((r) => r.repoId.toLowerCase().includes(lw));
  if (contains.length === 1) return { ok: true, repo: contains[0]! };
  if (contains.length > 1) return { ok: false, reason: 'ambiguous', candidates: contains };

  return { ok: false, reason: 'unknown', candidates: repos };
}

interface Handle {
  cg: CodeGraph;
  lastUsed: number;
  graphDatabase: string;
  updatedAt: string;
}

const LIST_TTL_MS = Number(process.env.SPANNERCG_REPO_LIST_TTL_MS ?? 60_000);
const RESOLVE_FRESHNESS_TTL_MS = Number(process.env.SPANNERCG_REPO_RESOLVE_TTL_MS ?? 5_000);
const HANDLE_IDLE_MS = Number(process.env.SPANNERCG_REPO_IDLE_MS ?? 30 * 60_000);
const HANDLE_CEILING = Number(process.env.SPANNERCG_REPO_HANDLE_CEILING ?? 64);
// A registry read that never answers (unreachable endpoint) must NOT hang a
// cross-repo tool call for the 120s Spanner RPC deadline — bound it so the
// call fails fast into success-shaped outage guidance.
const LIST_TIMEOUT_MS = Number(process.env.SPANNERCG_REPO_LIST_TIMEOUT_MS ?? 8_000);

// The gRPC section runs on every query, so it gets a much shorter limit, and a
// failure is remembered so that the next queries do not wait again.
const LINK_TIMEOUT_MS = 1_000;
const LINK_FAILURE_TTL_MS = 30_000;
const LINK_CACHE_MAX = 2_000;

/** Registry read didn't answer in time / at all — surfaced success-shaped by
 *  the tool layer (an environmental condition, not a malfunction). */
export class RegistryUnavailableError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!(ms > 0)) return p;
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new RegistryUnavailableError(`registry read timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export class RepoRouter {
  private listCache: { at: number; repos: RepoInfo[] } | null = null;
  private listInFlight: Promise<RepoInfo[]> | null = null;
  private handles = new Map<string, Handle>();
  private opening = new Map<string, Promise<CodeGraph>>();
  private closed = false;
  private linkRegistry: Promise<LinkRegistry> | null = null;
  private linkCache = new Map<string, { at: number; value: Promise<SymbolLookup> }>();
  private linkFailedAt = new Map<string, number>();

  /** @param reg registry coordinates (instance + optional project/db/endpoint).
   *  Only COORDS — a committed `registry` block's `repoId` rides along
   *  harmlessly, and the machine-config path (engineer-attach, CUJ J3) has no
   *  repoId at all: the router serves the whole instance, not one repo. */
  constructor(
    private readonly reg: Omit<RegistryBackendConfig, 'repoId'> & { repoId?: string },
    private readonly deps?: RepoRouterDeps
  ) {}

  /** The instance the router serves, for display (`omni @ <endpoint>` on Omni). */
  get instanceLabel(): string {
    return isOmniConfig(this.reg) || this.reg.backend === 'postgres' ? formatSpannerBackendLabel(this.reg) : this.reg.instance; // pg-fork: postgres backend
  }

  /** Kick off a background list fetch so the served-repo list is warm by the
   *  time `initialize` wants it — WITHOUT blocking anything (respond-fast
   *  contract #172: never make a Spanner read gate startup). Fire-and-forget. */
  warm(): void {
    this.listRepos().catch(() => undefined);
  }

  /** The cached repo list if one is warm, else null. Synchronous — for the
   *  initialize instructions, which must not await a registry read. */
  cachedRepos(): RepoInfo[] | null {
    return this.listCache ? this.listCache.repos : null;
  }

  /** Served repos, newest activity first. Cached briefly so a burst of tool
   *  calls in one session shares one registry round trip; a miss (unknown
   *  repo) or freshness check on an open handle refreshes so a just-added or
   *  just-synced repo self-heals immediately. */
  async listRepos(force = false): Promise<RepoInfo[]> {
    const now = nowMs();
    if (!force && this.listCache && now - this.listCache.at < LIST_TTL_MS) return this.listCache.repos;
    if (this.listInFlight) return this.listInFlight;

    const p = this.fetchRepos();
    this.listInFlight = p;
    try {
      return await p;
    } finally {
      if (this.listInFlight === p) this.listInFlight = null;
    }
  }

  private async fetchRepos(): Promise<RepoInfo[]> {
    if (this.deps?.listRepos) {
      try {
        const rows = await withTimeout(this.deps.listRepos(), LIST_TIMEOUT_MS);
        const repos: RepoInfo[] = rows.map((r) => ({
          repoId: r.repo_id,
          graphDatabase: r.graph_database,
          headSha: r.head_sha ?? null,
          languages: r.languages ?? null,
          updatedAt: r.updated_at,
        }));
        this.listCache = { at: nowMs(), repos };
        return repos;
      } catch (err) {
        if (this.listCache && !isOmniConfig(this.reg) && this.reg.backend !== 'postgres') return this.listCache.repos; // pg-fork: postgres backend: no stale cache, like omni
        throw new RegistryUnavailableError(
          `The shared instance's registry (${this.instanceLabel}) is unreachable right now: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const { RegistryStore } = await import('../registry/registry-store');
    const store = RegistryStore.open({
      ...fromConnectionProfile(toConnectionProfile(this.reg)),
      database: this.reg.database,
    });
    try {
      // Bound the read so an unreachable registry fails fast instead of hanging
      // the whole tool call for the Spanner RPC deadline.
      const rows = await withTimeout(store.listRepos(), LIST_TIMEOUT_MS);
      const repos: RepoInfo[] = rows.map((r) => ({
        repoId: r.repo_id,
        graphDatabase: r.graph_database,
        headSha: r.head_sha ?? null,
        languages: r.languages ?? null,
        updatedAt: r.updated_at,
      }));
      this.listCache = { at: nowMs(), repos };
      return repos;
    } catch (err) {
      // Serve a stale cache if we have one on Cloud (a transient blip shouldn't
      // drop cross-repo); on local Spanner Omni, a stopped local container must
      // surface immediately rather than masking the outage behind a stale cache.
      if (this.listCache && !isOmniConfig(this.reg) && this.reg.backend !== 'postgres') return this.listCache.repos; // pg-fork: postgres backend: no stale cache, like omni
      throw new RegistryUnavailableError(
        `The shared instance's registry (${this.instanceLabel}) is unreachable right now: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      await store.close().catch(() => undefined);
    }
  }

  /** Resolve a name to a repo, refreshing the list once on an initial miss or
   *  when a handle is already cached for the resolved repo (so a live `sync`
   *  that bumped `repos.updated_at` invalidates the cached handle after the
   *  freshness TTL). */
  async resolve(name: string): Promise<RepoResolution> {
    const freshnessTtlMs = this.deps?.resolveFreshnessTtlMs ?? RESOLVE_FRESHNESS_TTL_MS;
    const hadCache = this.listCache !== null;
    const cacheAge = this.listCache ? nowMs() - this.listCache.at : Infinity;
    let res = resolveRepoName(name, await this.listRepos());
    if (!res.ok && res.reason === 'unknown' && hadCache) {
      res = resolveRepoName(name, await this.listRepos(true));
    } else if (res.ok && hadCache && this.handles.has(res.repo.repoId) && cacheAge >= freshnessTtlMs) {
      res = resolveRepoName(name, await this.listRepos(true));
    }
    return res;
  }

  /** Open (or reuse) a read-only SpannerCG for a resolved repo. */
  async open(repo: RepoInfo): Promise<CodeGraph> {
    // Reuse a cached handle ONLY if it still points at the repo's CURRENT graph
    // database AND commit timestamp (`updatedAt`) — a repo rebuilt under a new
    // db name or updated via `spannercg sync` must not keep serving stale
    // in-memory search/graph caches.
    const hit = this.handles.get(repo.repoId);
    if (hit && hit.graphDatabase === repo.graphDatabase && hit.updatedAt === repo.updatedAt) {
      hit.lastUsed = nowMs();
      return hit.cg;
    }
    if (hit) this.dispose(repo.repoId, hit);

    const openKey = `${repo.repoId}\0${repo.graphDatabase}\0${repo.updatedAt}`;
    const inFlight = this.opening.get(openKey);
    if (inFlight) return inFlight;

    this.evictIdle();
    const cfg: SpannerBackendConfig = {
      ...fromConnectionProfile(toConnectionProfile(this.reg)),
      database: repo.graphDatabase,
    };
    const displayRoot = path.join(
      os.tmpdir(),
      'spannercg-remote',
      repo.repoId.replace(/[^a-zA-Z0-9_-]/g, '_') || '_'
    );

    const p = (async () => {
      const cg = this.deps?.openGraph
        ? await this.deps.openGraph(cfg, displayRoot)
        : await (await import('../index')).CodeGraph.openAttachedFromConfig(cfg, displayRoot);
      if (this.closed) {
        try { cg.destroy(); } catch { /* best effort */ }
        return cg;
      }
      const prev = this.handles.get(repo.repoId);
      if (prev && prev.cg !== cg) {
        this.dispose(repo.repoId, prev);
      }
      this.handles.set(repo.repoId, {
        cg,
        lastUsed: nowMs(),
        graphDatabase: repo.graphDatabase,
        updatedAt: repo.updatedAt,
      });
      return cg;
    })();

    this.opening.set(openKey, p);
    try {
      return await p;
    } finally {
      if (this.opening.get(openKey) === p) {
        this.opening.delete(openKey);
      }
    }
  }

  /** The gRPC link rows of some files in a repo. Throws within about a second
   *  when the registry does not answer. */
  grpcRows(repoId: string, paths: string[]): Promise<SymbolLookup> {
    return this.linkRead(JSON.stringify([repoId, ...paths]), (reg) => reg.getGrpcRows(repoId, paths));
  }

  /** Both ends of a shared symbol, in every repo. Same limits as grpcRows. */
  lookupSymbol(symbolHash: Buffer): Promise<SymbolLookup> {
    return this.linkRead(symbolHash.toString('hex'), (reg) => reg.lookupSymbol(symbolHash));
  }

  /** Read another repo's graph under the same limits, to name a link's far end. */
  readForLink<T>(repoId: string, read: (cg: CodeGraph) => Promise<T>): Promise<T> {
    return this.bounded(`repo ${repoId}`, async () => {
      const res = await this.resolve(repoId);
      if (!res.ok || res.repo.repoId !== repoId) throw new Error(`"${repoId}" is not served`);
      return read(await this.open(res.repo));
    });
  }

  private linkRead(key: string, read: (reg: LinkRegistry) => Promise<SymbolLookup>): Promise<SymbolLookup> {
    const now = nowMs();
    const hit = this.linkCache.get(key);
    if (hit && now - hit.at < (this.deps?.resolveFreshnessTtlMs ?? RESOLVE_FRESHNESS_TTL_MS)) return hit.value;
    const value = this.bounded('registry', async () => read(await this.openLinkRegistry()));
    if (this.linkCache.size >= LINK_CACHE_MAX) this.linkCache.clear();
    this.linkCache.set(key, { at: now, value });
    value.catch(() => { if (this.linkCache.get(key)?.value === value) this.linkCache.delete(key); });
    return value;
  }

  /** One registry connection for all link reads. A failed open is not kept. */
  private openLinkRegistry(): Promise<LinkRegistry> {
    return (this.linkRegistry ??= (async () => {
      if (this.deps?.openRegistry) return this.deps.openRegistry();
      const { RegistryStore } = await import('../registry/registry-store');
      return RegistryStore.open({
        ...fromConnectionProfile(toConnectionProfile(this.reg)),
        database: this.reg.database,
      });
    })().catch((err) => {
      this.linkRegistry = null;
      throw err;
    }));
  }

  /** Run `fn` for at most LINK_TIMEOUT_MS, and fail at once for a while after
   *  a failure. A late success clears the failure. */
  private bounded<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const failedAt = this.linkFailedAt.get(key);
    if (failedAt !== undefined && nowMs() - failedAt < LINK_FAILURE_TTL_MS) {
      return Promise.reject(new RegistryUnavailableError(`${key} did not answer a moment ago`));
    }
    const work = fn();
    return withTimeout(work, LINK_TIMEOUT_MS).catch((err) => {
      this.linkFailedAt.set(key, nowMs());
      work.then(() => this.linkFailedAt.delete(key), () => undefined);
      throw err;
    });
  }

  private evictIdle(): void {
    const now = nowMs();
    for (const [id, h] of this.handles) {
      if (now - h.lastUsed > HANDLE_IDLE_MS) { this.dispose(id, h); }
    }
    // Ceiling backstop: drop the least-recently-used until under the cap.
    if (this.handles.size >= HANDLE_CEILING) {
      const byAge = [...this.handles.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [id, h] of byAge) {
        if (this.handles.size < HANDLE_CEILING) break;
        this.dispose(id, h);
      }
    }
  }

  private dispose(id: string, h: Handle): void {
    this.handles.delete(id);
    try { h.cg.destroy(); } catch { /* best effort */ }
  }

  closeAll(): void {
    this.closed = true;
    for (const [id, h] of this.handles) this.dispose(id, h);
    this.linkRegistry?.then((reg) => reg.close()).catch(() => undefined);
    this.linkRegistry = null;
  }
}

// Isolated so the one Date.now() in this module is easy to see (and mock).
function nowMs(): number { return Date.now(); }
