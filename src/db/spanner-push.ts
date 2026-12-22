/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Local-index → Spanner push (docs/design/spanner-backend.md §3.2).
 *
 * The spannercg pipeline is LOCAL INDEX, REMOTE SERVE: extraction and
 * resolution always run against the local SQLite engine, and this module
 * pushes the finished graph to the shared Spanner database through the
 * phase-3 write path. Pushing is therefore a pure data copy of an already
 * CONSISTENT graph — no resolution, no parsing, no ordering hazards beyond
 * the ones storeFileBundles already handles.
 *
 * Incremental by construction: the remote `files` table's content hashes are
 * diffed against the local ones, and only changed/removed files transfer.
 *   1. deleteFiles(changed ∪ removed)   — cascades outgoing edges, cleans
 *      incoming cross-file edges into the doomed nodes
 *   2. storeFileBundles(changed)        — three-stage flush
 *   3. insertEdges(cross-file edges INTO changed files from UNCHANGED files)
 *      — restores the incoming edges step 1 removed whose source files were
 *      not re-pushed
 *   4. metadata stamp                   — indexed_commit_sha / indexed_at /
 *      schema_version, so attached clones can show drift
 *
 * A first push to an empty database is the degenerate case (everything is
 * "changed", steps 1 and 3 are no-ops).
 */

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Node, Edge, FileRecord } from '../types';
import type { QueryBuilder } from './queries';
import { SpannerStore } from './spanner-store';
import { shouldStoreSource, type SpannerBackendConfig } from './spanner-config';
import { tlog } from '../ui/timing-log';
import { validatePathWithinRoot } from '../utils';

/** Rows the push reads straight off the local SQLite handle. */
interface RawSqlite {
  prepare(sql: string): { all(...args: unknown[]): unknown[] };
}

export interface PushResult {
  filesPushed: number;
  filesDeleted: number;
  edgesRestored: number;
  unchanged: number;
  /** Split points pre-created on a fresh-database push (0 = incremental
   *  push, disabled via SPANNERCG_SPLIT_EVERY=0, or endpoint without
   *  AddSplitPoints support). */
  splitPointsAdded: number;
  /** Present only when the fused claimed push also ran the registry stage
   *  (structural copy of RegistryPushResult — kept inline so this module
   *  never imports from src/registry/, which imports computeFingerprint
   *  from here). */
  registry?: { filesPushed: number; filesRemoved: number; defRows: number; refRows: number; unchanged: number };
}

/** The graph schema version stamped into project_metadata on every push. */
export const SPANNER_GRAPH_SCHEMA_VERSION = 1;

/**
 * Open the project database, creating it (schema included) when it doesn't
 * exist yet — the writer-mode entry point. Existence is probed with one
 * metadata read; a gRPC NOT_FOUND (code 5) means "no database".
 */
export async function openOrCreateSpannerStore(cfg: SpannerBackendConfig): Promise<SpannerStore> {
  const grpcCode = (err: unknown): number | undefined =>
    (err as { grpcCode?: number }).grpcCode ?? (err as { code?: number }).code;
  const store = SpannerStore.open(cfg);
  try {
    await store.getMetadata('schema_version');
    return store;
  } catch (err) {
    // The store wraps client failures in SpannerBackendError (grpcCode);
    // accept the raw client shape too for robustness.
    if (grpcCode(err) !== 5) throw err; // not NOT_FOUND — auth/network/etc., surface it
    await store.close().catch(() => undefined);
  }
  // Right after `drop-repo` of the same name (the rebuild ritual), the
  // backend can still be tearing the old database down: a create landing in
  // that window can vanish with it, and the push then dies mid-flight on
  // NOT_FOUND. Verify the created database actually answers, retrying the
  // create a couple of times before giving up.
  for (let attempt = 0; ; attempt++) {
    let created: SpannerStore;
    try {
      created = await SpannerStore.create(cfg);
    } catch (err) {
      if (grpcCode(err) !== 6) throw err; // 6 = ALREADY_EXISTS: an earlier create half-landed
      created = SpannerStore.open(cfg);
    }
    try {
      await created.getMetadata('schema_version');
      return created;
    } catch (err) {
      await created.close().catch(() => undefined);
      if (grpcCode(err) !== 5 || attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 750 * (attempt + 1)));
    }
  }
}

export function gitHead(projectRoot: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

/**
 * Build per-file bundles from the local graph. A bundle's edges are the ones
 * its file OWNS (source node lives in the file); `file_seq` order is the
 * SQLite rowid (extraction) order, which storeFileBundles stamps per bundle.
 */
let cachedExtractorVersion: string | null = null;
/** package.json version — the extractor-logic component of the push fingerprint. */
function extractorVersion(): string {
  if (cachedExtractorVersion !== null) return cachedExtractorVersion;
  try {
    cachedExtractorVersion =
      (JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version?: string }).version ?? '';
  } catch {
    cachedExtractorVersion = '';
  }
  return cachedExtractorVersion;
}

/** A file's unresolved-reference rows (pending AND failed), for the push. */
function loadFileRefs(raw: RawSqlite, filePath: string): Array<Record<string, unknown>> {
  try {
    return (raw.prepare('SELECT * FROM unresolved_refs WHERE file_path = ? ORDER BY id').all(filePath) as Array<Record<string, unknown>>)
      .map((r) => ({
        fromNodeId: r.from_node_id as string,
        referenceName: r.reference_name as string,
        referenceKind: r.reference_kind as string,
        line: r.line as number,
        column: r.col as number,
        candidates: r.candidates ? JSON.parse(r.candidates as string) : undefined,
        filePath: r.file_path as string,
        language: r.language as string,
        status: (r.status as string) ?? 'pending',
        nameTail: (r.name_tail as string) ?? '',
      }));
  } catch {
    return [];
  }
}

function sqliteRowToNode(r: Record<string, unknown>): Node {
  return {
    id: r.id as string,
    kind: r.kind as Node['kind'],
    name: r.name as string,
    qualifiedName: r.qualified_name as string,
    filePath: r.file_path as string,
    language: r.language as Node['language'],
    startLine: r.start_line as number,
    endLine: r.end_line as number,
    startColumn: r.start_column as number,
    endColumn: r.end_column as number,
    docstring: (r.docstring as string | null) ?? undefined,
    signature: (r.signature as string | null) ?? undefined,
    visibility: r.visibility as Node['visibility'],
    isExported: r.is_exported === 1,
    isAsync: r.is_async === 1,
    isStatic: r.is_static === 1,
    isAbstract: r.is_abstract === 1,
    decorators: r.decorators ? (JSON.parse(r.decorators as string) as string[]) : undefined,
    typeParameters: r.type_parameters
      ? (JSON.parse(r.type_parameters as string) as string[])
      : undefined,
    returnType: (r.return_type as string | null) ?? undefined,
    updatedAt: r.updated_at as number,
  };
}

function sqliteRowToEdge(r: Record<string, unknown>): Edge {
  return {
    source: r.source as string,
    target: r.target as string,
    kind: r.kind as Edge['kind'],
    line: (r.line as number | null) ?? undefined,
    column: (r.col as number | null) ?? undefined,
    provenance: (r.provenance as Edge['provenance']) ?? undefined,
    metadata: r.metadata ? (JSON.parse(r.metadata as string) as Record<string, unknown>) : undefined,
    sourceFilePath: (r.source_file_path as string | undefined) ?? undefined,
  };
}

/**
 * Push the local graph to Spanner. Every BatchWrite mutation group uses only
 * idempotent `upsert`/`deleteRows` mutations and deterministic row keys.
 */
/** Stable file→shard assignment (FNV-1a). Every edge's interleave parent is
 *  a node in the SAME file, so a by-file partition never splits a row from
 *  the parent it needs — shards are fully independent. */
export function shardOfPath(path: string, count: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % count;
}

export async function pushGraphToSpanner(opts: {
  raw: RawSqlite;
  queries: QueryBuilder;
  store: SpannerStore;
  projectRoot: string;
  /** Run as one worker of a multi-process push: only files with
   *  shardOfPath(path, count) === index are pushed/deleted by this process.
   *  A single Node process tops out well below a large instance's write
   *  capacity (one core does all SQLite reads, row mapping, and proto
   *  serialization) — N workers with disjoint by-file shards scale the
   *  client. Worker 0 keeps the singleton duties (pre-split, metadata
   *  stamp); the driver must run workers concurrently and treat the push
   *  as complete only when ALL workers succeed. */
  shard?: { index: number; count: number };
  /** Fence/liveness hook, called before each slab's writes (registry §4.3:
   *  slab-granular for the graph path — the residual window is closed by
   *  takeover healing, not prevention). */
  beforeSlab?: () => Promise<void>;
  /** A diff the caller already computed (the registry-claimed push path
   *  computes one for plan persistence). Passing it avoids a SECOND full
   *  remote files-inventory pull — the claim + fence guarantee nothing
   *  wrote between the caller's diff and this push. */
  diff?: PushDiff;
  /** See computePushDiff. Unused when `diff` is passed. */
  unloaded?: ReadonlySet<string>;
  /** Explicit override for whether to store source bodies in `file_contents`. */
  storeSource?: boolean;
}): Promise<PushResult> {
  const { raw, queries, store, projectRoot, shard, beforeSlab, storeSource } = opts;
  const isSingleton = !shard || shard.index === 0; // pre-split + metadata owner
  const inMyShard = (path: string): boolean =>
    !shard || shardOfPath(path, shard.count) === shard.index;

  // Stage timing lines (CLI-only path): the tier report showed a flat
  // ~6.5-min floor for a 5-slab push — attribute it instead of guessing.
  const tDiff = Date.now();
  const diff = opts.diff ?? (await computePushDiff(raw, queries, store, opts.unloaded));
  tlog(`[push-timing] diff ${opts.diff ? 'reused' : 'computed'} in ${Date.now() - tDiff}ms`);
  const { remoteByPath, removed, allChanged, unchanged } = diff;
  const changedSet = new Set(allChanged);

  if (allChanged.length === 0 && removed.length === 0) {
    if (isSingleton) await stampMetadata(store, queries, projectRoot, [], { storeSource });
    return { filesPushed: 0, filesDeleted: removed.length, edgesRestored: 0, unchanged, splitPointsAdded: 0 };
  }

  // 1. Drop stale remote state for changed + removed files whenever the remote
  //    DB already holds any rows (`remoteByPath.size > 0` or un-receipted
  //    Stage-1 orphans after an interrupted Slab-0 push). On a genuinely empty
  //    database (`!hasRemoteData`), `toDelete` stays empty; for un-receipted
  //    files (`!remoteByPath.has(p)`), pre-filter via the indexed `nodes`
  //    `file_path` prefix (`idx_nodes_file_line`) so brand-new files and
  //    never-pushed slabs do not trigger unindexed `unresolved_refs` scans.
  const hasRemoteData =
    remoteByPath.size > 0 ||
    (typeof store.hasAnyGraphRows === 'function' ? await store.hasAnyGraphRows() : false);
  let toDelete: string[] = [];
  if (hasRemoteData) {
    const myReceiptedChanged = allChanged.filter((p) => remoteByPath.has(p) && inMyShard(p));
    const myUnreceiptedChanged = allChanged.filter((p) => !remoteByPath.has(p) && inMyShard(p));
    const tProbe = Date.now();
    const orphanUnreceipted =
      myUnreceiptedChanged.length > 0 && typeof store.filterPathsWithRemoteNodes === 'function'
        ? await store.filterPathsWithRemoteNodes(myUnreceiptedChanged)
        : [];
    if (myUnreceiptedChanged.length > 0) {
      tlog(`[push-timing] orphan node probe: ${orphanUnreceipted.length}/${myUnreceiptedChanged.length} unreceipted files had remote nodes in ${Date.now() - tProbe}ms`);
    }
    toDelete = [...new Set([...myReceiptedChanged, ...orphanUnreceipted, ...removed.filter(inMyShard)])];
  }
  const tDelete = Date.now();
  if (toDelete.length > 0) {
    // Big removals can run minutes — say what is happening in plain words
    // BEFORE going quiet (small ones stay silent; the summary covers them).
    if (toDelete.length >= 1_000) {
      console.log(`Clearing ${toDelete.length.toLocaleString('en-US')} outdated files from the remote codebase knowledge…`);
    }
    await store.deleteFiles(toDelete);
    tlog(`[push-timing] ${toDelete.length} outdated files removed in ${Date.now() - tDelete}ms`);
  }
  // Sharded workers slab-iterate only their files; changedSet stays GLOBAL —
  // the restore pass must not treat another shard's re-pushed file as an
  // unchanged edge owner.
  const myChanged = shard ? allChanged.filter(inMyShard) : allChanged;

  // 2. Push the changed files' bundles — raw content hash plus the
  //    derivation parts as their own columns, and the file's unresolved
  //    reference rows (the retry queue is graph state: a stateless writer
  //    must be able to pull it back, task #25).
  //
  //    STREAMED in slabs of files: materializing a whole stage's mutation
  //    groups was O(graph) memory (a mega-repo push GC-thrashed a 12GB heap
  //    and stalled ~5 minutes building 3.5M groups before the first byte hit
  //    the wire). Per-slab staging is safe: an edge row requires only its
  //    interleave PARENT (the source node), which always travels in the same
  //    slab as its file; targets are NOT-ENFORCED keys. A slab's files rows
  //    (the fingerprint markers) land only after that slab's data — so a
  //    crash mid-push re-diffs to exactly the unpushed remainder.
  const changedNodeIds = new Set<string>();
  const trackChangedNodes = hasRemoteData; // only non-fresh pushes delete + restore incoming edges

  // Fresh-database pushes pre-split `nodes` before the first write (Spanner
  // guide: "manage split points"): a new table is one split, so the whole
  // load initially hammers a single server. Every Nth node id (ascending)
  // becomes a split boundary — and edges ride along, interleaved in their
  // source node, so this spreads ~all graph rows. SQLite's BINARY text
  // order is bytewise, matching Spanner's STRING sort, so sampled ids are
  // valid ascending boundaries. Advisory by design: local endpoints may not
  // implement AddSplitPoints, and skipping costs only warm-up time.
  let splitPointsAdded = 0;
  const splitEvery = Math.floor(Number(process.env.SPANNERCG_SPLIT_EVERY ?? 500000));
  if (!trackChangedNodes && splitEvery > 0 && isSingleton) {
    try {
      const sampled = raw
        .prepare(
          'SELECT id FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn, COUNT(*) OVER () AS total FROM nodes) WHERE rn % ? = 0 AND rn < total'
        )
        .all(splitEvery) as Array<{ id: string }>;
      splitPointsAdded = await store.addSplitPoints('nodes', sampled.map((r) => [r.id]));
    } catch {
      // Advisory: proceed unsplit rather than fail the push.
    }
  }
  const tSlabs = Date.now();
  await pushFileSlabs(raw, store, myChanged, diff, trackChangedNodes ? changedNodeIds : undefined, beforeSlab);
  tlog(`[push-timing] ${myChanged.length} changed files uploaded in ${Date.now() - tSlabs}ms`);

  // 2b. Store source bodies for the changed files (E3 / task #54) when opted in
  //     so a consumer with NO local checkout can still read code. Runs per-shard,
  //     decoupled from the slab machinery: interleaved in `files`, so it
  //     lands AFTER the slab's `files` rows exist. Re-read from disk here
  //     (source text is not carried in the local graph — keeps local SQLite
  //     small, task #50); hash-verify against the authoritative content hash
  //     and skip on mismatch (a mid-edit race) rather than store a lie.
  const tBodies = Date.now();
  await pushFileContents(store, projectRoot, myChanged, diff.localByPath, { storeSource });
  tlog(`[push-timing] source bodies stored in ${Date.now() - tBodies}ms`);

  // 3. Restore cross-file edges INTO the changed files from UNCHANGED files
  //    (step 1 removed them; the unchanged owners were not re-pushed).
  //    Skipped entirely on a fresh-database push: nothing was deleted, so
  //    there is nothing to restore (and the full node→file map it builds is
  //    ~300MB at mega-repo scale).
  let edgesRestored = 0;
  if (trackChangedNodes) {
    const tRestore = Date.now();
    edgesRestored = await restoreIncomingEdges(raw, store, changedNodeIds, changedSet);
    tlog(`[push-timing] ${edgesRestored} fan-in edges restored in ${Date.now() - tRestore}ms`);
  }

  // 4. Freshness + provenance stamp; the re-binding dirty-set has shipped.
  //    Shard workers > 0 skip both — the dirty-set is only clear once ALL
  //    shards land, and the stamp values are identical across workers.
  if (isSingleton) {
    try { queries.setMetadata('push_dirty_files', '[]'); } catch { /* advisory */ }
    await stampMetadata(store, queries, projectRoot, [...allChanged, ...removed], { storeSource });
  }

  // filesDeleted reports files REMOVED FROM DISK — a user fact. Changed
  // files' stale remote copies (also in toDelete) are internal bookkeeping
  // and made a plain edit read as "removed 1 file" in the summary.
  return { filesPushed: myChanged.length, filesDeleted: removed.filter(inMyShard).length, edgesRestored, unchanged, splitPointsAdded };
}

/** Everything the push decides from, computed once. Shared by the
 *  single-process push and the multi-process orchestrator (whose workers
 *  receive explicit path lists and must NOT re-diff per bucket). */
export interface PushDiff {
  localByPath: Map<string, FileRecord>;
  scipHashByPath: Map<string, string>;
  version: string;
  remoteByPath: Map<string, FileRecord>;
  removed: string[];
  allChanged: string[];
  unchanged: number;
}

/**
 * Derivation-aware fingerprint diff (task #25). A file's REMOTE rows are a
 * function of (source bytes, extractor version, that file's SCIP document),
 * so the remote comparison key composes all three: a regenerated artifact
 * or a spannercg upgrade re-pushes exactly the files whose derived rows can
 * differ — with no file-content change and no manual full push. The LOCAL
 * files.content_hash keeps its raw-bytes meaning (sync's change detection
 * depends on it); only the remote stores the composite (a stored composite
 * can't be inverted back into the raw hash a stateless writer needs when
 * hydrating). Also folds in the durable dirty-set from sync's re-binding
 * invalidation: edges on UNCHANGED files were rewritten, so their
 * fingerprints cannot flag them — sync records their paths in metadata.
 */
/** THE push fingerprint — hash(content ∥ extractor version ∥ scip doc hash).
 *  One definition, used by the graph push AND the registry push: the two
 *  receipt walls must speak the same language or cross-target reasoning
 *  about convergence breaks. */
export function computeFingerprint(
  contentHash: string,
  ver: string | undefined,
  scipHash: string | undefined
): string {
  return createHash('sha256')
    .update(contentHash).update('\0')
    .update(ver ?? '').update('\0')
    .update(scipHash ?? '')
    .digest('hex');
}

/** The LOCAL-side inputs of the diff — everything a slab push needs to
 *  build bundles. Multi-process workers rebuild this from their own SQLite
 *  handle (cheap, no remote round trip) instead of receiving it over IPC. */
export function localSlabContext(
  raw: RawSqlite,
  queries: QueryBuilder
): Pick<PushDiff, 'localByPath' | 'scipHashByPath' | 'version'> & { localFiles: FileRecord[] } {
  const localFiles = queries.getAllFiles();
  const localByPath = new Map(localFiles.map((f) => [f.path, f]));
  let scipHashByPath = new Map<string, string>();
  try {
    scipHashByPath = new Map(
      (raw.prepare('SELECT path, scip_doc_hash FROM files WHERE scip_doc_hash IS NOT NULL').all() as Array<{ path: string; scip_doc_hash: string }>)
        .map((r) => [r.path, r.scip_doc_hash])
    );
  } catch { /* pre-migration local db */ }
  return { localFiles, localByPath, scipHashByPath, version: extractorVersion() };
}

export async function computePushDiff(
  raw: RawSqlite,
  queries: QueryBuilder,
  store: SpannerStore,
  /** Files a stateless sync did not load (HydrateResult.unloaded). A version
   *  or SCIP difference alone must not re-push them: the scratch would replace
   *  their remote rows with a partial set. The dirty-set still applies —
   *  hydrateDirtyFilesForPush completes those files first. */
  unloaded?: ReadonlySet<string>
): Promise<PushDiff> {
  const { localFiles, localByPath, scipHashByPath, version } = localSlabContext(raw, queries);
  const localFingerprint = (f: FileRecord): string =>
    computeFingerprint(f.contentHash, version, scipHashByPath.get(f.path));

  const remote = await store.getAllFiles();
  const remoteByPath = new Map(remote.map((f) => [f.path, f]));
  const removed = remote.filter((f) => !localByPath.has(f.path)).map((f) => f.path);
  const changed = localFiles
    .filter((f) => {
      if (unloaded?.has(f.path)) return false;
      const r = remoteByPath.get(f.path);
      return !r || computeFingerprint(r.contentHash, r.extractorVersion, r.scipDocHash) !== localFingerprint(f);
    })
    .map((f) => f.path);
  let dirtyExtra: string[] = [];
  try {
    const recorded = JSON.parse(queries.getMetadata('push_dirty_files') ?? '[]') as string[];
    const seen = new Set(changed);
    dirtyExtra = recorded.filter((f) => {
      if (!localByPath.has(f) || seen.has(f)) return false;
      seen.add(f);
      return true;
    });
  } catch { /* no dirty-set recorded */ }
  const allChanged = [...changed, ...dirtyExtra];
  return {
    localByPath,
    scipHashByPath,
    version,
    remoteByPath,
    removed,
    allChanged,
    unchanged: localFiles.length - allChanged.length,
  };
}

/**
 * Stream the given files' bundles to the store in slabs. Indexed per-file
 * reads (a full-scan-per-slab predecessor was quadratic: minutes of
 * sqlite3VdbeExec before the first byte reached the wire); bounded memory —
 * a slab's files rows (the fingerprint markers) land only after that slab's
 * data, so a crash re-diffs to exactly the unpushed remainder. Used by the
 * single-process push and by multi-process workers pushing bucket path
 * lists.
 */
export async function pushFileSlabs(
  raw: RawSqlite,
  store: SpannerStore,
  paths: string[],
  ctx: Pick<PushDiff, 'localByPath' | 'scipHashByPath' | 'version'>,
  collectNodeIds?: Set<string>,
  beforeSlab?: () => Promise<void>
): Promise<void> {
  const SLAB_FILES = Math.max(1, Number(process.env.SPANNERCG_PUSH_FILE_SLAB ?? 2000));
  const slabNodesStmt = raw.prepare('SELECT rowid AS rid, * FROM nodes WHERE file_path = ? ORDER BY rid');
  const slabEdgesStmt = raw.prepare(
    'SELECT e.* FROM edges e JOIN nodes n ON n.id = e.source WHERE n.file_path = ?'
  );
  // In-flight visibility: a large push (a build migration re-pushing every
  // SCIP-covered file) runs many minutes with no output between the
  // stale-delete line and the completion line — observed as "stuck" on a
  // 55K-file push. Persistent per-10% lines, quiet for ordinary tiers.
  const progressStep = paths.length >= 5000 ? Math.max(1, Math.floor(paths.length / 10)) : 0;
  let nextProgress = progressStep;
  for (let i = 0; i < paths.length; i += SLAB_FILES) {
    if (beforeSlab) await beforeSlab(); // §4.3: fence/liveness check per slab
    if (progressStep && i >= nextProgress) {
      console.log(`Publishing codebase knowledge… ${i.toLocaleString('en-US')} of ${paths.length.toLocaleString('en-US')} files uploaded`);
      while (nextProgress <= i) nextProgress += progressStep;
    }
    const slabPaths = paths.slice(i, i + SLAB_FILES);
    const slab = slabPaths.map((p) => {
      const file = ctx.localByPath.get(p)!;
      return {
        file: { ...file, scipDocHash: ctx.scipHashByPath.get(p), extractorVersion: ctx.version },
        nodes: (slabNodesStmt.all(p) as Array<Record<string, unknown>>).map(sqliteRowToNode),
        edges: (slabEdgesStmt.all(p) as Array<Record<string, unknown>>).map(sqliteRowToEdge),
        refs: loadFileRefs(raw, p) as unknown as import('../types').UnresolvedReference[],
      };
    });
    if (collectNodeIds) for (const b of slab) for (const n of b.nodes) collectNodeIds.add(n.id);
    await store.storeFileBundles(slab);
  }
}

/** Cap on a single stored source body (bytes of UTF-8). Extraction already
 *  refuses files > 1 MB, so a body reaching here is ≤1 MB; this is a
 *  defensive second ceiling (Spanner STRING(MAX) tops out ~2.5 MB) — an
 *  over-cap file simply stores no body and reads fall back to as-built/disk. */
const MAX_STORED_CONTENT_BYTES = Math.max(
  0,
  Number(process.env.SPANNERCG_MAX_STORED_CONTENT_BYTES ?? 2 * 1024 * 1024)
);

/**
 * Store the raw source bodies of `paths` so a consumer with no local checkout
 * can read the code (E3 / task #54). Re-reads each file from `projectRoot`
 * (source text is deliberately NOT carried in the local graph), hashes it, and
 * skips any file whose bytes no longer match the authoritative content hash the
 * graph was built from (a mid-edit race) — storing a divergent body would make
 * a stale answer look verbatim. One batched write via `putFileContents`;
 * rows interleave in `files`, so this runs only AFTER the slab's `files` rows
 * exist. Opt-in by default (enabled via `storeSource: true` in `spannercg.json`,
 * `--store-source`, or `SPANNERCG_STORE_SOURCE=1`).
 */
export async function pushFileContents(
  store: SpannerStore,
  projectRoot: string,
  paths: string[],
  localByPath: Map<string, FileRecord>,
  opts?: { storeSource?: boolean }
): Promise<void> {
  if (!shouldStoreSource(projectRoot, opts?.storeSource) || paths.length === 0) return;
  const entries: Array<{ path: string; content: string; contentHash: string }> = [];
  for (const p of paths) {
    const rec = localByPath.get(p);
    if (!rec) continue;
    // STRICT containment (no allowSymlinkEscape): a body that would be SERVED
    // to a checkout-free consumer must never carry out-of-root bytes reached
    // through an in-root symlink escape — that would persist a #527 leak into
    // the shared store. Skip such files (their graph rows still index).
    const abs = validatePathWithinRoot(projectRoot, p);
    if (abs === null) continue;
    let text: string;
    try {
      text = fs.readFileSync(abs, 'utf-8');
    } catch {
      continue; // file gone/unreadable at push time — no body stored
    }
    if (MAX_STORED_CONTENT_BYTES && Buffer.byteLength(text, 'utf8') > MAX_STORED_CONTENT_BYTES) continue;
    // Truthfulness gate: only store bytes that match the hash the graph rows
    // were derived from. Same sha256-over-utf8 as extraction's hashContent.
    const hash = createHash('sha256').update(text).digest('hex');
    if (hash !== rec.contentHash) continue;
    entries.push({ path: p, content: text, contentHash: rec.contentHash });
  }
  await store.putFileContents(entries);
}

/** Restore cross-file edges INTO the changed files from UNCHANGED files
 *  (deleteFiles removed them; the unchanged owners were not re-pushed).
 *  `changedSet` must be the GLOBAL changed set even under sharding — a
 *  concurrently re-pushed file is never an "unchanged" edge owner. */
export async function restoreIncomingEdges(
  raw: RawSqlite,
  store: SpannerStore,
  changedNodeIds: Set<string>,
  changedSet: Set<string>
): Promise<number> {
  // Scoped per changed-node chunk — the previous version loaded the ENTIRE
  // nodes and edges tables into JS (2.28M + 6.4M rows at IntelliJ) to
  // restore fan-in into a handful of files: ~3 min of the flat push floor
  // the tier report exposed. The target probes ride idx_edges_target_kind's
  // prefix; the JOIN reproduces the old source-known filter exactly (an
  // edge whose source node is missing was skipped then, is dropped by the
  // JOIN now).
  if (changedNodeIds.size === 0) return 0;
  // Fast path: when every local file is in `changedSet` (e.g. full-repo
  // takeover heal), zero edges can originate outside `changedSet`.
  const totalFiles = Number(
    (raw.prepare('SELECT COUNT(*) AS n FROM files').all() as Array<{ n: number }>)[0]?.n ?? 0
  );
  if (totalFiles > 0 && changedSet.size >= totalFiles) return 0;

  const ids = [...changedNodeIds];
  const incoming: Edge[] = [];
  const CHUNK = 500;
  const fullChunkSql = `SELECT e.*, s.file_path AS source_file_path FROM edges e JOIN nodes s ON s.id = e.source WHERE e.target IN (${Array(CHUNK).fill('?').join(',')})`;
  const fullChunkStmt = ids.length >= CHUNK ? raw.prepare(fullChunkSql) : null;
  for (let i = 0; i < ids.length; i += CHUNK) {
    // Yield periodically across hundreds of synchronous SQLite chunks (e.g.
    // ~135K nodes on a half-repo recovery) so the #850 60s main-thread
    // liveness watchdog never mistakes SQLite scan work for a wedged loop.
    if (i > 0 && (i / CHUNK) % 16 === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const chunk = ids.slice(i, i + CHUNK);
    const rows = (
      chunk.length === CHUNK && fullChunkStmt
        ? fullChunkStmt.all(...chunk)
        : raw
            .prepare(
              `SELECT e.*, s.file_path AS source_file_path FROM edges e JOIN nodes s ON s.id = e.source WHERE e.target IN (${chunk.map(() => '?').join(',')})`
            )
            .all(...chunk)
    ) as Array<Record<string, unknown>>;
    for (const r of rows) {
      if (changedSet.has(r.source_file_path as string)) continue;
      // Keep the alias: sqliteRowToEdge carries it into Edge.sourceFilePath,
      // which the Spanner edge row now requires (NOT NULL denormalization).
      incoming.push(sqliteRowToEdge(r));
    }
  }
  return incoming.length > 0 ? await store.insertEdges(incoming) : 0;
}

export async function stampMetadata(
  store: SpannerStore,
  queries: QueryBuilder,
  projectRoot: string,
  changedFiles?: string[],
  opts?: { storeSource?: boolean }
): Promise<void> {
  // Mirror the local lifecycle metadata (index_state, versions, …) so
  // attached clones see the same status surface, then add push provenance.
  for (const [key, value] of Object.entries(queries.getAllMetadata())) {
    await store.setMetadata(key, value);
  }
  await store.setMetadata('schema_version', String(SPANNER_GRAPH_SCHEMA_VERSION));
  await store.setMetadata('indexed_at', String(Date.now()));
  await store.setMetadata('store_source', shouldStoreSource(projectRoot, opts?.storeSource) ? '1' : '0');
  const head = gitHead(projectRoot);
  if (head) await store.setMetadata('indexed_commit_sha', head);
  // Per-graph aggregate constants, precomputed from the LOCAL graph (the
  // reference implementation) so attached readers never run the expensive
  // server-side aggregates: the dominant-file self-join alone measured 41s
  // of every cold explore on a 1.6M-edge graph at 100 PU. Values are
  // by-construction identical to what the reader's fallback would compute.
  //
  // The dominant-file self-join is ALSO too expensive to run per push:
  // 158.4s against IntelliJ's 6.4M-edge local graph — it WAS the constant
  // ~2m50s floor of every push, no-ops included (found by elimination: the
  // per-stage [push-timing] lines summed to ~7s of a 2m56s window). The
  // per-file counts are now maintained INCREMENTALLY in file_edge_stats:
  // absolute recomputes for exactly the push diff's changed ∪ removed set
  // (the completeness of which Spanner's own diff already depends on),
  // seeded once when the table is empty, sample-verified every push, and
  // rebuilt loudly on any mismatch. Callers with no diff (unknown change
  // set) trigger a full rebuild — correct, just slow once.
  try {
    const tDom = Date.now();
    // Bulk pushes (fresh database: changed ≈ every file) take
    // the single rebuild query — one whole-graph pass beats hundreds of
    // thousands of per-file probes. The incremental loop is for syncs.
    const bulk = changedFiles !== undefined && changedFiles.length >= 10_000;
    if (changedFiles === undefined || bulk || queries.fileEdgeStatsNeedsSeed()) {
      const rows = queries.rebuildFileEdgeStats();
      tlog(`[push-timing] file_edge_stats full rebuild: ${Date.now() - tDom}ms (${rows} files)`);
    } else {
      queries.recomputeFileEdgeStats(changedFiles);
      const drifted = queries.sampleVerifyFileEdgeStats();
      if (drifted.length > 0) {
        tlog(
          `[push-timing] file_edge_stats sample-verify MISMATCH (${drifted.slice(0, 3).join(', ')}${drifted.length > 3 ? ', …' : ''}) — rebuilding`
        );
        queries.rebuildFileEdgeStats();
      }
      tlog(`[push-timing] file_edge_stats maintain + verify: ${Date.now() - tDom}ms (${changedFiles.length} files)`);
    }
    await store.setMetadata('agg_dominant_file', JSON.stringify(queries.getDominantFileFromStats() ?? null));
  } catch { /* reader falls back to the live aggregate */ }
  try {
    const stats = queries.getStats();
    await store.setMetadata('agg_graph_stats', JSON.stringify(stats));
  } catch { /* ditto */ }
  try {
    // Ground-truth file insertion order for the reader's search shim: scan-
    // order tie-breaks depend on it, and it is NOT derivable from paths.
    await store.setMetadata('agg_file_order', JSON.stringify(queries.getFileOrderByRowid()));
  } catch { /* shim falls back to the walk-order approximation */ }
}
