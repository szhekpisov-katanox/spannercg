/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Terminal text views over the instance portal snapshot (PortalData) — the
 * rendering layer behind `spannercg status` (instance overview, the default)
 * and `spannercg status --repo <name>` (one repo's detail).
 *
 * Pure functions: PortalData in, plain string out. No color, no network, no
 * process state — the same snapshot the HTML portal and live dashboard render,
 * shown as text. Kept out of bin/ so the views are unit-testable with the
 * portal collector's injectable fixtures.
 */

import { formatSpannerBackendLabel, isOmniConfig } from '../db/connection-profile';
import type { PortalData, RepoSummary } from './types';

const fmt = (n: number | null | undefined): string =>
  n == null ? '—' : n.toLocaleString('en-US');

const pct = (p: number | null | undefined): string =>
  p == null ? '—' : `${Math.round(p)}%`;

/** Top languages by indexed file count, compact ("c, cpp +3"). */
function langSummary(repo: RepoSummary, max = 3): string {
  const byFiles = repo.scale.filesByLanguage
    .filter((l) => l.files > 0)
    .sort((a, b) => b.files - a.files)
    .map((l) => l.language);
  const langs = byFiles.length > 0 ? byFiles : (repo.identity.languages ?? []);
  if (langs.length === 0) return '—';
  const head = langs.slice(0, max).join(', ');
  return langs.length > max ? `${head} +${langs.length - max}` : head;
}

/** Left-align into a fixed-width column (content wider than the column keeps
 *  its full width — a long repo id must never be truncated into ambiguity). */
const pad = (s: string, w: number): string => (s.length >= w ? s : s + ' '.repeat(w - s.length));

interface Col { header: string; value: (r: RepoSummary) => string }

const OVERVIEW_COLUMNS: Col[] = [
  { header: 'REPO', value: (r) => r.identity.repoId },
  { header: 'STATUS', value: (r) => r.status },
  { header: 'FILES', value: (r) => fmt(r.scale.files) },
  { header: 'NODES', value: (r) => fmt(r.scale.nodes) },
  { header: 'EDGES', value: (r) => fmt(r.scale.edges) },
  { header: 'VERIFIED', value: (r) => pct(r.quality.compilerVerifiedPct) },
  { header: 'BUILT', value: (r) => r.freshness.ageLabel ?? '—' },
  { header: 'COMMIT', value: (r) => r.freshness.headShaShort ?? '—' },
  { header: 'LANGUAGES', value: (r) => langSummary(r) },
];

/**
 * The default `spannercg status` view: every repo on the shared instance with
 * its vitals, plus instance totals. `localNote` (optional) is a trailing line
 * about the directory the command ran from — the bridge back to the local
 * project view.
 */
export function renderInstanceStatus(
  data: PortalData,
  opts: {
    localNote?: string | null;
    /** A real repo id to substitute into the example commands (the current
     *  directory's repo when it resolves, else the caller's pick) — makes
     *  the Explore block copy-pastable instead of `<name>` placeholders. */
    exampleRepo?: string | null;
  } = {}
): string {
  const { instance, repos } = data;
  const isOmni = isOmniConfig(instance) || instance.backend === 'postgres'; // pg-fork: postgres backend: renders like omni
  const instLabel = isOmni ? formatSpannerBackendLabel(instance) : instance.instance;
  const lines: string[] = [];
  lines.push('');
  lines.push('SpannerCG Status — shared instance');
  lines.push('');
  lines.push(
    isOmni
      ? `Instance:  ${instLabel}`
      : `Instance:  ${instance.instance}${instance.project && instance.project !== '—' ? `   (project ${instance.project})` : ''}`
  );
  // "Catalog" (not "registry"): the user-facing name for the shared database
  // that lists what's indexed — same word the CLI already uses ("Symbol
  // catalog: recorded N files…"). "Registry" is internal vocabulary.
  lines.push(`Catalog:   ${instance.registryDatabase}`);
  const statusBits = Object.entries(instance.reposByStatus)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`)
    .join(' · ');
  lines.push(`Repos:     ${instance.repoCount}${statusBits ? `   (${statusBits})` : ''}`);
  lines.push(`Totals:    ${fmt(instance.totalNodes)} nodes · ${fmt(instance.totalEdges)} edges · ${fmt(instance.totalFiles)} files`);
  lines.push('');

  if (repos.length === 0) {
    lines.push('No repos are indexed on this instance yet.');
    lines.push('Onboard one from its checkout:  spannercg index');
  } else {
    const sorted = [...repos].sort((a, b) => b.scale.nodes - a.scale.nodes);
    const widths = OVERVIEW_COLUMNS.map((c) =>
      Math.max(c.header.length, ...sorted.map((r) => c.value(r).length))
    );
    lines.push(OVERVIEW_COLUMNS.map((c, i) => pad(c.header, widths[i]!)).join('  ').trimEnd());
    for (const r of sorted) {
      lines.push(OVERVIEW_COLUMNS.map((c, i) => pad(c.value(r), widths[i]!)).join('  ').trimEnd());
    }
    if (opts.localNote) {
      lines.push('');
      lines.push(opts.localNote);
    }
    // One streamlined Explore block instead of scattered hints — aligned
    // command → what-it-does pairs, with a REAL repo name substituted when
    // the caller knows one so every line is copy-pastable.
    const name = opts.exampleRepo ?? sorted[0]?.identity.repoId ?? '<name>';
    const explore: Array<[string, string]> = [
      [`spannercg status --repo ${name}`, 'one repo in detail'],
      ['spannercg status --dashboard', 'interactive portal — code search & call-graph exploration (--html <file> writes a shareable page)'],
      [`spannercg explore "<symbols>" --repo ${name}`, 'ask about the code from the terminal'],
    ];
    const cmdWidth = Math.max(...explore.map(([c]) => c.length));
    lines.push('');
    lines.push('Explore:');
    for (const [cmd, what] of explore) {
      lines.push(`  ${pad(cmd, cmdWidth)}   ${what}`);
    }
  }
  if (repos.length === 0 && opts.localNote) {
    lines.push('');
    lines.push(opts.localNote);
  }
  lines.push('');
  return lines.join('\n');
}

export type RepoMatch =
  | { ok: true; repo: RepoSummary }
  | { ok: false; reason: 'unknown' | 'ambiguous'; names: string[] };

/**
 * Lenient repo-name resolution, mirroring the MCP router's spirit: exact id,
 * else exact tail segment, else unique substring — all case-insensitive.
 */
export function matchRepo(repos: RepoSummary[], name: string): RepoMatch {
  const q = name.toLowerCase();
  const ids = repos.map((r) => r.identity.repoId);
  const exact = repos.filter((r) => r.identity.repoId.toLowerCase() === q);
  if (exact.length === 1) return { ok: true, repo: exact[0]! };
  const tail = repos.filter((r) => {
    const segs = r.identity.repoId.toLowerCase().split('/');
    return segs[segs.length - 1] === q;
  });
  if (tail.length === 1) return { ok: true, repo: tail[0]! };
  if (tail.length > 1) return { ok: false, reason: 'ambiguous', names: tail.map((r) => r.identity.repoId) };
  const sub = repos.filter((r) => r.identity.repoId.toLowerCase().includes(q));
  if (sub.length === 1) return { ok: true, repo: sub[0]! };
  if (sub.length > 1) return { ok: false, reason: 'ambiguous', names: sub.map((r) => r.identity.repoId) };
  return { ok: false, reason: 'unknown', names: ids };
}

/** `spannercg status --repo <name>`: one repo's full card. */
export function renderRepoDetail(repo: RepoSummary, data: PortalData): string {
  const { identity, freshness, scale, quality, jobs, status } = repo;
  const lines: string[] = [];
  lines.push('');
  lines.push(`SpannerCG Status — ${identity.repoId}`);
  lines.push('');
  lines.push(`Status:            ${status}`);
  lines.push(`Built:             ${freshness.ageLabel ?? '—'}${freshness.headShaShort ? `   (commit ${freshness.headShaShort})` : ''}`);
  if (identity.extractorVersion) lines.push(`Indexed with:      v${identity.extractorVersion}`);
  if (freshness.activeHeartbeatAgeSec != null) {
    lines.push(`Active job:        heartbeat ${freshness.activeHeartbeatAgeSec}s ago`);
  }
  lines.push('');
  // Where this repo's knowledge physically lives — the full Spanner address
  // (maintainer requirement: project + instance + database together, so the
  // repo card is self-sufficient for gcloud/console lookups).
  const isOmni = isOmniConfig(data.instance) || data.instance.backend === 'postgres'; // pg-fork: postgres backend: renders like omni
  const instLabel = isOmni ? formatSpannerBackendLabel(data.instance) : data.instance.instance;
  lines.push('Location:');
  if (!isOmni && data.instance.project && data.instance.project !== '—') {
    lines.push(`  GCP project:      ${data.instance.project}`);
  }
  lines.push(`  ${data.instance.backend === 'postgres' ? 'PostgreSQL:      ' : 'Spanner instance:'} ${instLabel}`); // pg-fork: postgres backend
  lines.push(`  Graph database:   ${identity.graphDatabase}`);
  lines.push('');
  lines.push('Scale:');
  lines.push(`  Files:   ${fmt(scale.files)}`);
  lines.push(`  Nodes:   ${fmt(scale.nodes)}`);
  lines.push(`  Edges:   ${fmt(scale.edges)}${scale.edgesPerNode ? `   (${scale.edgesPerNode.toFixed(1)} per node)` : ''}`);
  if (scale.approxLoc != null) lines.push(`  ~LoC:    ${fmt(scale.approxLoc)}`);
  const langs = scale.filesByLanguage.filter((l) => l.files > 0).sort((a, b) => b.files - a.files);
  if (langs.length > 0) {
    lines.push('  Languages:');
    for (const l of langs.slice(0, 8)) lines.push(`    ${pad(l.language, 12)} ${fmt(l.files)} files`);
    if (langs.length > 8) lines.push(`    … and ${langs.length - 8} more`);
  }
  lines.push('');
  lines.push('Answer quality:');
  lines.push(`  Compiler-verified relationships:  ${pct(quality.compilerVerifiedPct)}`);
  if (quality.scipCoveragePct != null) {
    lines.push(`  SCIP coverage:                    ${pct(quality.scipCoveragePct)}${quality.scipCoveredFiles != null ? ` (${fmt(quality.scipCoveredFiles)} files)` : ''}`);
  }
  if (quality.refResolutionPct != null) {
    lines.push(`  References resolved:              ${pct(quality.refResolutionPct)}`);
  }
  if (jobs.length > 0) {
    lines.push('');
    lines.push('Recent runs:');
    for (const j of jobs.slice(0, 3)) {
      const dur = j.durationSec != null ? ` in ${j.durationSec}s` : '';
      const err = j.error?.message ? `  — ${j.error.message}` : '';
      lines.push(`  ${pad(j.kind, 6)} ${pad(j.state, 14)} ${j.targetShaShort}${dur}${err}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** Compact machine-readable projection of the instance snapshot (`--json`). */
export function instanceStatusJson(data: PortalData, version: string): Record<string, unknown> {
  return {
    scope: 'instance',
    version,
    instance: {
      backend: data.instance.backend,
      ...(data.instance.endpoint ? { endpoint: data.instance.endpoint } : {}),
      project: data.instance.project,
      instance: data.instance.instance,
      registryDatabase: data.instance.registryDatabase,
      repoCount: data.instance.repoCount,
      totalNodes: data.instance.totalNodes,
      totalEdges: data.instance.totalEdges,
      totalFiles: data.instance.totalFiles,
      reposByStatus: data.instance.reposByStatus,
    },
    repos: data.repos.map((r) => ({
      repoId: r.identity.repoId,
      status: r.status,
      graphDatabase: r.identity.graphDatabase,
      files: r.scale.files,
      nodes: r.scale.nodes,
      edges: r.scale.edges,
      compilerVerifiedPct: r.quality.compilerVerifiedPct,
      languages: r.scale.filesByLanguage.filter((l) => l.files > 0).map((l) => l.language),
      headSha: r.freshness.headShaFull,
      indexedAtMs: r.freshness.indexedAtMs,
    })),
    generatedAtMs: data.generatedAtMs,
  };
}
