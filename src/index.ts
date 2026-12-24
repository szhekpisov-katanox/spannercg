/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SpannerCG
 *
 * A local-first code intelligence system that builds a semantic
 * knowledge graph from any codebase.
 */

import * as path from 'path';
import {
  Node,
  NodeKind,
  Edge,
  FileRecord,
  ExtractionResult,
  Subgraph,
  TraversalOptions,
  SearchOptions,
  SearchResult,
  SegmentMatch,
  Context,
  GraphStats,
  TaskInput,
  TaskContext,
  BuildContextOptions,
  FindRelevantContextOptions,
  UnresolvedReference,
} from './types';
import { DatabaseConnection, getDatabasePath, removeDatabaseFiles } from './db';
import { WalCheckpointValve, resolveWalValveMb } from './db/wal-valve';
import { QueryBuilder } from './db/queries';
import { GraphStore } from './db/driver';
import { SqliteStore } from './db/sqlite-store';
import { SpannerStore } from './db/spanner-store';
import { type SpannerBackendConfig } from './db/spanner-config';
import { formatSpannerBackendLabel } from './db/connection-profile';
import { SpannerBackendError } from './errors';
import { resolveAttachBackend, resolveWriterTarget, resolveWriterTargetSync, resolveRegistryTarget, AttachResolutionError } from './db/attach-resolver';
import { pushGraphToSpanner, PushResult, openOrCreateSpannerStore } from './db/spanner-push';
import { assertScipRunPolicy, ScipGuardError, isScipGuardError } from './db/scip-guard';
import { tlog } from './ui/timing-log';
import { BatchingStore } from './db/batching-store';
import {
  isInitialized,
  createDirectory,
  removeDirectory,
  validateDirectory,
} from './directory';
import {
  ExtractionOrchestrator,
  IndexProgress,
  IndexResult,
  SyncResult,
  extractFromSource,
  initGrammars,
} from './extraction';
import {
  ReferenceResolver,
  createResolver,
  ResolutionResult,
} from './resolution';
import { GraphTraverser, GraphQueryManager } from './graph';
import { ContextBuilder, createContextBuilder } from './context';
import { Mutex, FileLock } from './utils';
import { FileWatcher, WatchOptions, PendingFile, LockUnavailableError } from './sync';
import { EXTRACTION_VERSION } from './extraction/extraction-version';
import { getCodeGraphDir } from './directory';
import { deriveProjectNameTokens } from './search/query-utils';
import { CodeGraphPackageVersion } from './mcp/version';
import { segmentLookupVariants, splitIdentifierSegments } from './search/identifier-segments';
import { createYielder } from './resolution/cooperative-yield';
import { minRefsForPool } from './resolution/resolver-pool';

// Re-export types for consumers
export * from './types';
// Storage building blocks for embedded/SDK consumers that drive the graph
// directly (open a DB, run prepared queries) rather than through the SpannerCG
// facade. Exposed from the package entry so they no longer require deep imports
// into dist/ (issue #354).
export { getDatabasePath, DatabaseConnection } from './db';
export { QueryBuilder } from './db/queries';
export {
  getCodeGraphDir,
  isInitialized,
  findNearestCodeGraphRoot,
  SPANNERCG_DIR,
} from './directory';
export { IndexProgress, IndexResult, SyncResult } from './extraction';
export { detectLanguage, isLanguageSupported, isGrammarLoaded, getSupportedLanguages, initGrammars, loadGrammarsForLanguages, loadAllGrammars } from './extraction';
export { ResolutionResult } from './resolution';
export {
  CodeGraphError,
  FileError,
  ParseError,
  DatabaseError,
  SearchError,
  VectorError,
  ConfigError,
  Logger,
  setLogger,
  getLogger,
  silentLogger,
  defaultLogger,
} from './errors';
export { Mutex, FileLock, processInBatches, debounce, throttle, MemoryMonitor } from './utils';
export { FileWatcher, WatchOptions, PendingFile, LockUnavailableError } from './sync';
export { MCPServer } from './mcp';

/**
 * Options for initializing a new CodeGraph project
 */
export interface InitOptions {
  /** Whether to run initial indexing after init */
  index?: boolean;

  /** Progress callback for indexing */
  onProgress?: (progress: IndexProgress) => void;
}

/**
 * Options for opening an existing SpannerCG project
 */
export interface OpenOptions {
  /** Whether to run sync if files have changed */
  sync?: boolean;

  /** Whether to run in read-only mode */
  readOnly?: boolean;
}

/**
 * Options for indexing
 */
export interface IndexOptions {
  /** Progress callback */
  onProgress?: (progress: IndexProgress) => void;

  /** Abort signal for cancellation */
  signal?: AbortSignal;

  /** Enable verbose logging (worker lifecycle, memory, timeouts) */
  verbose?: boolean;
  /** Watcher fast path: reconcile ONLY these project-relative paths (see ExtractionOrchestrator.sync). */
  paths?: string[];

  /**
   * One or more user-supplied SCIP inputs (each a .scip file or a targetroot
   * directory of per-file documents; a mixed-language repo has one per
   * compiler toolchain). Applied as a compiler-resolved edge overlay after
   * extraction and BEFORE resolution: covered files' unresolved refs are
   * consumed, making SCIP their sole cross-file resolver.
   */
  scipIndexPath?: string | string[];
}

/** Whether an `IndexOptions['scipIndexPath']` carries at least one artifact path. */
function hasScipInput(p: IndexOptions['scipIndexPath']): p is string | string[] {
  return Array.isArray(p) ? p.length > 0 : Boolean(p);
}

/**
 * Main SpannerCG class
 *
 * Provides the primary interface for interacting with the code knowledge graph.
 */
export class CodeGraph {
  private db: DatabaseConnection;
  private queries: QueryBuilder;
  /** Async driver seam over the same connection — what the query/serve path
   *  (graph, context, MCP-facing read APIs) runs on. The sync `queries` stays
   *  for the SQLite-specific indexing internals. */
  private store!: GraphStore;
  private projectRoot: string;
  // Assigned via wireLayers() from the constructor (and again on reopen) — the
  // `!` tells TS these are definitely set even though the assignment is one
  // method call away from the constructor body.
  private orchestrator!: ExtractionOrchestrator;
  private resolver!: ReferenceResolver;
  private graphManager!: GraphQueryManager;
  private traverser!: GraphTraverser;
  private contextBuilder!: ContextBuilder;

  /**
   * Attach mode (spannercg, docs/design/spanner-backend.md §3.2): this
   * instance serves READS from a shared Spanner database and has NO local
   * SQLite index. `db`/`queries`/`orchestrator`/`resolver` are throwing
   * stubs — any code path that reaches them is a local-index operation that
   * attach mode must refuse, and the stub's error says so.
   */
  private readonly attachMode: boolean;
  private spannerStore: SpannerStore | null = null;
  /** Attach mode only: whether the §7 memory mirror is serving reads. */
  private mirrorEngaged = false;
  /** Whether the most recent `indexAll()`/`sync()` on this instance supplied a `--scip` artifact. */
  private runCarriedScip = false;

  // Mutex for preventing concurrent indexing operations (in-process)
  private indexMutex = new Mutex();

  // File lock for preventing concurrent writes across processes (CLI, MCP, git hooks)
  private fileLock: FileLock;

  // File watcher for auto-sync on file changes
  private watcher: FileWatcher | null = null;

  private constructor(
    db: DatabaseConnection,
    queries: QueryBuilder,
    projectRoot: string,
    attach?: { store: SpannerStore }
  ) {
    this.attachMode = !!attach;
    this.db = db;
    this.queries = queries;
    this.projectRoot = projectRoot;
    this.fileLock = new FileLock(
      path.join(getCodeGraphDir(projectRoot), 'spannercg.lock')
    );
    if (attach) {
      this.spannerStore = attach.store;
      this.wireAttachedLayers(attach.store);
    } else {
      this.wireLayers();
    }
  }

  /** A Proxy that throws an actionable error on ANY member access — the
   *  attach-mode stand-in for every local-index-only collaborator. */
  private static attachStub<T extends object>(what: string): T {
    return new Proxy({} as T, {
      get() {
        throw new Error(
          `This project is ATTACHED to the remote codebase knowledge (read-only). ` +
            `"${what}" needs a local index — run indexing from a writer clone ` +
            `(one with a .spannercg/ directory) or remove the "spanner" block ` +
            `from spannercg.json to index locally.`
        );
      },
    });
  }

  /** Attach-mode wiring: reads flow through the SpannerStore; every
   *  local-index collaborator is a throwing stub. */
  private wireAttachedLayers(store: SpannerStore): void {
    try {
      store.setProjectNameTokens(deriveProjectNameTokens(this.projectRoot));
    } catch {
      // Best-effort: ranking still works without it.
    }
    this.store = store;
    this.orchestrator = CodeGraph.attachStub('indexing');
    this.resolver = CodeGraph.attachStub('reference resolution');
    this.graphManager = new GraphQueryManager(this.store);
    this.traverser = new GraphTraverser(this.store);
    this.contextBuilder = createContextBuilder(
      this.projectRoot,
      this.store,
      this.traverser
    );
  }

  /**
   * (Re)build the query/extraction/graph layers over the current `this.queries`
   * (which wraps `this.db`). Factored out of the constructor so `reopenIfReplaced`
   * can rebuild them against a fresh connection without duplicating the wiring.
   * The path-based `fileLock` is independent of the DB handle, so it stays put.
   */
  private wireLayers(): void {
    // Down-weight the project name as a query term in search ranking — it names
    // the whole repo, not a symbol, so it has no discriminative value (#720).
    try {
      this.queries.setProjectNameTokens(deriveProjectNameTokens(this.projectRoot));
    } catch {
      // Best-effort: ranking still works without it.
    }
    this.store = new SqliteStore(this.queries);
    this.orchestrator = new ExtractionOrchestrator(this.projectRoot, this.queries);
    this.resolver = createResolver(this.projectRoot, this.queries);
    this.graphManager = new GraphQueryManager(this.store);
    this.traverser = new GraphTraverser(this.store);
    this.contextBuilder = createContextBuilder(
      this.projectRoot,
      this.store,
      this.traverser
    );
  }

  /**
   * Heal a stale database handle in place. If `.spannercg/` was removed and
   * recreated at the SAME path while this instance held the DB open — a git
   * worktree removed and re-added, or `rm -rf .spannercg` + `spannercg index` —
   * our open fd points at the now-unlinked inode and can never see the new
   * index, so every query returns the pre-removal snapshot until the process
   * restarts (#925). When that's detected, open the live file at the same path,
   * rebuild the query layers, and swap them IN PLACE, so every holder of this
   * instance (the MCP daemon's default project, cached projectPath connections)
   * heals without a restart. Returns true iff it reopened.
   *
   * POSIX-only in practice: `isReplacedOnDisk` never fires on Windows (an open
   * file can't be unlinked there, and st_ino is unreliable).
   */
  reopenIfReplaced(): boolean {
    if (this.attachMode) return false; // no local file to be replaced
    if (!this.db.isReplacedOnDisk()) return false;
    const dbPath = this.db.getPath();
    // Open the live file FIRST — if that throws (e.g. mid-recreate), the old
    // handle stays in place and the caller retries on the next query, rather
    // than leaving this instance with no connection at all.
    const fresh = DatabaseConnection.open(dbPath);
    const stale = this.db;
    this.db = fresh;
    this.queries = new QueryBuilder(fresh.getDb());
    this.wireLayers();
    // Releasing the dead handle also frees the leaked db/-wal/-shm fds that were
    // pinning the unlinked inode (#925).
    try { stale.close(); } catch { /* the old inode is gone; closing just frees fds */ }
    return true;
  }

  // ===========================================================================
  // Lifecycle Methods
  // ===========================================================================

  /**
   * Initialize a new CodeGraph project
   *
   * Creates the .spannercg directory, database, and configuration.
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Initialization options
   * @returns A new CodeGraph instance
   */
  static async init(projectRoot: string, options: InitOptions = {}): Promise<CodeGraph> {
    await initGrammars();
    const resolvedRoot = path.resolve(projectRoot);

    // Check if already initialized
    if (isInitialized(resolvedRoot)) {
      throw new Error(`SpannerCG already initialized in ${resolvedRoot}`);
    }

    // Create directory structure
    createDirectory(resolvedRoot);

    // Initialize database
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    const instance = new CodeGraph(db, queries, resolvedRoot);

    // Run initial indexing if requested
    if (options.index) {
      await instance.indexAll({ onProgress: options.onProgress });
    }

    return instance;
  }

  /**
   * Initialize synchronously (without indexing)
   */
  static initSync(projectRoot: string): CodeGraph {
    const resolvedRoot = path.resolve(projectRoot);

    // Check if already initialized
    if (isInitialized(resolvedRoot)) {
      throw new Error(`SpannerCG already initialized in ${resolvedRoot}`);
    }

    // Create directory structure
    createDirectory(resolvedRoot);

    // Initialize database
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    return new CodeGraph(db, queries, resolvedRoot);
  }

  /**
   * Open an existing SpannerCG project
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Open options
   * @returns A SpannerCG instance
   */
  static async open(projectRoot: string, options: OpenOptions = {}): Promise<CodeGraph> {
    await initGrammars();
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized
    if (!isInitialized(resolvedRoot)) {
      throw new Error(`SpannerCG not initialized in ${resolvedRoot}. Run 'spannercg index' there to onboard it.`);
    }

    // Validate directory structure
    const validation = validateDirectory(resolvedRoot);
    if (!validation.valid) {
      throw new Error(`Invalid SpannerCG directory: ${validation.errors.join(', ')}`);
    }

    // Open database
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.open(dbPath);
    const queries = new QueryBuilder(db.getDb());

    const instance = new CodeGraph(db, queries, resolvedRoot);

    // Sync if requested
    if (options.sync) {
      await instance.sync();
    }

    return instance;
  }

  /**
   * Rebuild the project's database from scratch and return a fresh, empty
   * instance — the "same result as a fresh init" semantics that `spannercg
   * index` documents.
   *
   * Unlike `open()` followed by `clear()`, this DISCARDS the existing
   * `.spannercg/spannercg.db` (and its `-wal`/`-shm` sidecars) before
   * re-initializing, instead of opening the old database and DELETE-ing every
   * row. On a large or pre-fix poisoned index — e.g. an old graph that scanned
   * an ignored gitlink corpus (#1065) into ~1.6M nodes with a multi-GB WAL —
   * the per-row `nodes_fts` delete-trigger churn blocks the main thread long
   * enough to trip the #850 liveness watchdog before indexing even starts, so a
   * full re-index could never recover the bad state (#1067). Discarding the
   * files is O(1) regardless of size, reclaims the disk, and sidesteps opening
   * (and running migrations against) the poisoned database entirely.
   */
  static async recreate(projectRoot: string): Promise<CodeGraph> {
    await initGrammars();
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized — recreate REBUILDS an existing project; it is not a
    // first-time `init`.
    if (!isInitialized(resolvedRoot)) {
      throw new Error(`SpannerCG not initialized in ${resolvedRoot}. Run 'spannercg index' there to onboard it.`);
    }

    const dbPath = getDatabasePath(resolvedRoot);
    try {
      removeDatabaseFiles(dbPath);
    } catch (err) {
      // POSIX unlinks an open file fine; this fires mainly on Windows when a
      // live daemon/MCP server still holds the database. Turn the raw EBUSY into
      // an actionable instruction instead of a generic failure.
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not rebuild the index — the database file is in use (${reason}). ` +
          `Stop any running SpannerCG MCP server/daemon for this project and retry, ` +
          `or remove the ${getCodeGraphDir(resolvedRoot)} directory and run "spannercg index".`
      );
    }

    // Re-create an empty, freshly-schema'd database at the same path.
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    return new CodeGraph(db, queries, resolvedRoot);
  }

  /**
   * Open for query-only use: no grammar initialization (query paths never
   * parse; the MCP query pool must not pay tree-sitter startup) and no sync.
   * Async because opening a store is async in general (a network backend
   * connects here); on SQLite it resolves synchronously.
   */
  static async openForQueries(projectRoot: string): Promise<CodeGraph> {
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized. A root with no local index can still be an
    // ATTACHED project — serve reads straight from the shared database.
    // Engineer-attach (CUJ J3): a repo committing only its identity (repoId /
    // git origin) resolves its database through the shared registry, using
    // coordinates from env or the machine config — see attach-resolver.ts.
    if (!isInitialized(resolvedRoot)) {
      const res = await resolveAttachBackend(resolvedRoot);
      if (res.ok) return CodeGraph.openAttachedFromConfig(res.cfg, resolvedRoot);
      if (res.reason === 'no-identity' || res.reason === 'no-coords') {
        // The pre-J3 shape of this error, kept verbatim — callers and agent
        // guidance key off "not initialized". The typed detail rides along.
        throw new Error(`SpannerCG not initialized in ${resolvedRoot}. Run 'spannercg index' there to onboard it.`);
      }
      // The repo names itself and this machine knows the registry, but the
      // lookup failed — surface the precise, actionable reason.
      throw new AttachResolutionError(res.reason, res.detail);
    }

    // Validate directory structure
    const validation = validateDirectory(resolvedRoot);
    if (!validation.valid) {
      throw new Error(`Invalid SpannerCG directory: ${validation.errors.join(', ')}`);
    }

    // Open database
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.open(dbPath);
    const queries = new QueryBuilder(db.getDb());

    return new CodeGraph(db, queries, resolvedRoot);
  }

  /**
   * Open in ATTACH mode: reads served from the shared Spanner database the
   * repo's identity resolves to in the registry; no local index required or
   * touched. Fails fast (with the store's actionable error) when the
   * database does not exist or is unreachable.
   */
  static async openAttached(projectRoot: string): Promise<CodeGraph> {
    const resolvedRoot = path.resolve(projectRoot);
    const res = await resolveAttachBackend(resolvedRoot);
    if (!res.ok) {
      if (res.reason === 'no-identity' || res.reason === 'no-coords') {
        throw new Error(
          `No Spanner backend configured in ${resolvedRoot} — commit a "repoId" in spannercg.json ` +
            `and run \`spannercg setup\` (or \`spannercg connect\`) on this machine.`
        );
      }
      throw new AttachResolutionError(res.reason, res.detail);
    }
    return CodeGraph.openAttachedFromConfig(res.cfg, resolvedRoot);
  }

  /**
   * Attach read-only to a Spanner graph from an explicit backend config — no
   * spannercg.json required (E3 / task #54: the instance-level MCP router opens
   * an arbitrary repo's database directly, with no checkout on disk). The
   * `displayRoot` is a label used only for path relativization and search
   * ranking; it may point at a non-existent directory. Bodies come from the
   * graph's stored content (E3 part 1), so no local files are needed.
   */
  static async openAttachedFromConfig(cfg: SpannerBackendConfig, displayRoot: string): Promise<CodeGraph> {
    const resolvedRoot = path.resolve(displayRoot);
    const store = SpannerStore.open(cfg);
    // Connectivity + provenance probe: one metadata read tells us the
    // database exists, we can auth, and which graph schema wrote it.
    const schemaVersion = await store.getMetadata('schema_version');
    if (schemaVersion === null) {
      await store.close().catch(() => undefined);
      throw new Error(
        `Spanner database "${cfg.database}" (${formatSpannerBackendLabel(cfg)}) has no SpannerCG ` +
          `graph yet. Index and push from a writer clone first (spannercg index).`
      );
    }
    const instance = new CodeGraph(
      CodeGraph.attachStub<DatabaseConnection>('the local database'),
      CodeGraph.attachStub<QueryBuilder>('local queries'),
      resolvedRoot,
      { store }
    );
    // Exact-parity search index (search-shim.ts): start the background build
    // NOW so its one full-nodes fetch overlaps session startup — by the time
    // an agent's first search lands it is usually ready, and every
    // search-family read then returns byte-identical results to a local
    // SQLite index of this graph.
    store.startSearchShim();
    // Remote serving without the mirror: wrap reads in the batching layer so
    // the ~40 N+1 call sites across traversal/render coalesce into batched
    // queries (measured 350 RPCs -> a fraction) without touching them.
    instance.store = BatchingStore.forRequest(store);
    instance.graphManager = new GraphQueryManager(instance.store);
    instance.traverser = new GraphTraverser(instance.store);
    instance.contextBuilder = createContextBuilder(resolvedRoot, instance.store, instance.traverser);
    // Graph reads always go to Spanner (through the batching layer above) —
    // whole-graph RAM mirroring doesn't scale to the repos remote serving
    // exists for and is not used. The ONE in-memory structure is the
    // search shim started above: search-family reads need FTS5 semantics for
    // cross-backend parity, and its nodes-only index is size-gated.
    return instance;
  }

  /**
   * Check if a directory has been initialized as a SpannerCG project
   */
  static isInitialized(projectRoot: string): boolean {
    return isInitialized(path.resolve(projectRoot));
  }

  /**
   * Close the SpannerCG instance and release resources
   */
  close(): void {
    void this.spannerStore?.close().catch(() => undefined);
    this.spannerStore = null;
    if (this.attachMode) {
      return;
    }
    this.unwatch();
    // Release file lock if held
    this.fileLock.release();
    this.db.close();
  }

  /**
   * Get the project root directory
   */
  getProjectRoot(): string {
    return this.projectRoot;
  }

  /**
   * Drop the cached `scip_corpus_hash` memo so a later `sync --scip` with the
   * same artifact re-applies the overlay instead of skipping it as a no-op.
   */
  private dropScipCorpusMemo(): void {
    try {
      if (this.queries.getMetadata('scip_corpus_hash')) {
        this.queries.setMetadata('scip_corpus_hash', '');
      }
    } catch { /* advisory */ }
  }

  // ===========================================================================
  // Indexing
  // ===========================================================================

  /**
   * Index all files in the project
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexAll(options: IndexOptions = {}): Promise<IndexResult> {
    if (this.attachMode) {
      return {
        success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0,
        nodesCreated: 0, edgesCreated: 0, durationMs: 0,
        errors: [{ message: 'This project is ATTACHED to the remote codebase knowledge (read-only). Indexing runs from a writer clone (one with a .spannercg/ directory); this clone only serves reads.', severity: 'error' as const }],
      };
    }
    return this.indexMutex.withLock(async () => {
      // Reset BEFORE acquiring the lock: a run that cannot take the lock (or
      // fails before applying the overlay) must never vouch for SCIP.
      this.runCarriedScip = false;
      if (hasScipInput(options.scipIndexPath)) {
        const { validateScipInputs } = await import('./extraction/scip-adapter');
        validateScipInputs(options.scipIndexPath);
      }
      try {
        this.fileLock.acquire();
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }
      // Defer WAL auto-checkpointing for the whole bulk run (#1231): the
      // default 1000-page interval re-writes hot pages into the main DB file
      // over and over — ~95% of all disk I/O during a bulk index, and a
      // 19+min → 45s difference on HDD-class storage. The valve bounds WAL
      // growth by backfilling PASSIVEly on a worker thread (never blocking
      // the writer or the #850 watchdog heartbeat); runMaintenance below does
      // the final fold-up before the interval is restored in the finally.
      // Kill switch: SPANNERCG_NO_WAL_DEFER=1. Non-WAL journal modes (some
      // network filesystems) have no WAL to defer — skip.
      // Fast-init: on a COMPLETELY fresh DB, trade crash-durability for speed
      // during the bulk build (journal in memory, no fsync). Safe because the
      // DB is disposable until the index completes — index_state stays
      // 'indexing' and a crashed init is re-run from scratch; existing DBs
      // (re-index/sync) never take this path. Kill switch:
      // SPANNERCG_NO_FAST_INIT=1 (same pattern as SPANNERCG_NO_WAL_DEFER).
      const freshDb = this.queries.getNodeAndEdgeCount().nodes === 0;
      const fastInit = process.env.SPANNERCG_NO_FAST_INIT !== '1' && freshDb;
      if (fastInit) {
        try {
          this.db.getDb().pragma('journal_mode = MEMORY');
          this.db.getDb().pragma('synchronous = OFF');
        } catch { /* keep WAL */ }
      }
      const deferWal = !fastInit && process.env.SPANNERCG_NO_WAL_DEFER !== '1' && this.db.getJournalMode() === 'wal';
      let walValve: WalCheckpointValve | null = null;
      let priorAutocheckpoint = 1000;
      // Set when the fastInit+pool path below defers autocheckpointing, so the
      // finally knows to restore the interval on that path too.
      let restoreAutocheckpoint = false;
      if (deferWal) {
        priorAutocheckpoint = this.db.getWalAutocheckpoint();
        this.db.setWalAutocheckpoint(0);
        walValve = new WalCheckpointValve(
          this.db,
          resolveWalValveMb(process.env.SPANNERCG_WAL_VALVE_MB, this.db.getDbFileSizeBytes()),
          undefined,
          options.verbose ? (m) => console.log(`[wal-valve] ${m}`) : undefined
        );
        walValve.start();
      }
      try {
        const before = this.queries.getNodeAndEdgeCount();
        // Mark the index as in-flight BEFORE any writes: a run killed
        // mid-index (OOM, SIGKILL, the #850 liveness watchdog) leaves this
        // marker behind, so `spannercg status` can tell a truncated index
        // from a completed one instead of silently serving partial results.
        try { this.queries.setMetadata('index_state', 'indexing'); } catch { /* metadata is advisory */ }
        // Same marker-first discipline for the SCIP corpus memo: a full index
        // re-derives every file it stores, so drop `scip_corpus_hash` up front;
        // only a fully-applied overlay below stamps it again.
        this.dropScipCorpusMemo();
        // Segment vocabulary starts empty and is repopulated by the node write
        // path as every file (re-)indexes below — so a full index is also the
        // orphan-cleanup pass for names deleted since the last one.
        try { this.queries.clearNameSegmentVocab(); } catch { /* vocab is advisory — never fail an index over it */ }
        // Bulk FTS mode for the mass-insert phase: drop the per-row FTS sync
        // triggers, rebuild nodes_fts once from the nodes table afterwards.
        // Crash inside the window is healed on the next DatabaseConnection.open.
        this.db.beginBulkNodeLoad();
        // Fresh-init only: also drop the parse-lane secondary indexes for the
        // mass insert (the store-writer's B-tree-maintenance floor, plan §4d)
        // and rebuild each in one scan afterwards. Incremental runs keep them
        // — they delete per-file rows mid-phase through the file_path indexes.
        if (freshDb) this.db.beginBulkParseLoad();
        let result: IndexResult;
        try {
          result = await this.orchestrator.indexAll(
            options.onProgress,
            options.signal,
            options.verbose,
            walValve ? () => walValve!.backpressure() : undefined,
            // Store-writer offload is fresh-DB-only: with any pre-existing
            // data the store path must read (existing-file checks, cross-file
            // edge snapshots) and delete, which belongs on one thread.
            freshDb ? { dbPath: this.db.getPath(), fastInit } : null
          );
        } finally {
          if (freshDb) {
            const tIdx = Date.now();
            await this.db.endBulkParseLoad();
            if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] parse-index-rebuild: ${Date.now() - tIdx}ms`);
          }
          const tFts = Date.now();
          this.db.endBulkNodeLoad();
          if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] fts-rebuild: ${Date.now() - tFts}ms`);
        }

        // Fold the parse phase's WAL BEFORE the first post-parse reads
        // (resolver re-init and resolution both read on the main thread):
        // paging a bulk-write-sized WAL there is what blew the #850
        // watchdog's 60s window in the #1231 repro. Off-thread + awaited,
        // so the event loop keeps turning.
        if (walValve) await walValve.foldNow();

        // Re-detect frameworks now that the index is populated. The resolver
        // is constructed with createResolver() before any files exist, so
        // framework resolvers whose detect() consults the indexed file list
        // (e.g. UIKit/SwiftUI scanning for imports, swift-objc-bridge looking
        // for both Swift and ObjC files) all return false on that initial pass
        // and silently drop themselves. Re-initializing here gives them a
        // chance to see the actual project before resolution runs.
        if (result.success && result.filesIndexed > 0) {
          const tReinit = Date.now();
          this.resolver.initialize();
          // Cross-file finalization (e.g. NestJS RouterModule prefixes). Runs
          // before resolution so updated names show up in subsequent reads.
          this.resolver.runPostExtract();
          if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] resolver-reinit: ${Date.now() - tReinit}ms`);
        }

        // SCIP overlay before resolution: compiler-resolved edges land first
        // and consume covered files' refs, so the heuristic name-matcher only
        // runs where the compiler had no answer.
        const scipSupplied = hasScipInput(options.scipIndexPath);
        if (result.success && result.filesIndexed > 0 && scipSupplied) {
          const tScip = Date.now();
          const { applyScipOverlay, hashScipInputs } = await import('./extraction/scip-adapter');
          options.onProgress?.({ phase: 'applying-scip', current: 0, total: 0 });
          const scipStats = await applyScipOverlay(this.queries, options.scipIndexPath!, this.projectRoot,
            (current, total) => options.onProgress?.({ phase: 'applying-scip', current, total }));
          // Stamp the corpus hash so the next sync can tell an artifact-only
          // refresh from a no-op (see the sync-path gate below).
          try { this.queries.setMetadata('scip_corpus_hash', hashScipInputs(options.scipIndexPath!)); } catch { /* advisory */ }
          console.log(
            `SCIP overlay: ${scipStats.edges} edges over ${scipStats.coveredFiles}/${scipStats.documents} documents ` +
            `(${Object.entries(scipStats.byKind).map(([k, v]) => `${k}:${v}`).join(' ')}) — ` +
            `${scipStats.refsConsumed} refs consumed, ${scipStats.unmatchedTargets} external/unmatched targets in ${Date.now() - tScip}ms`
          );
        }
        if (result.success) {
          this.runCarriedScip = scipSupplied;
        }

        // Resolve references to create call/import/extends edges
        if (result.success && result.filesIndexed > 0) {
          // Get count without loading all refs into memory
          const unresolvedCount = this.queries.getUnresolvedReferencesCount();

          // Fast-init leaves the DB in memory-journal (rollback) mode, where
          // the parallel resolver pool's read connections would contend with
          // the main writer's exclusive commits. When the pool will actually
          // run (enough pending refs), restore WAL BEFORE resolution so
          // readers never block the writer; otherwise stay in the fast mode
          // until the finally — sequential resolution has no readers.
          if (fastInit && unresolvedCount >= minRefsForPool()) {
            try {
              this.db.getDb().pragma('synchronous = NORMAL');
              this.db.getDb().pragma('journal_mode = WAL');
              // Defer auto-checkpointing for the resolution phase, same
              // rationale as the deferWal path above: at the default 1000-page
              // interval, the persist loop's edge inserts + ref deletes make
              // SQLite re-write hot B-tree pages into the main DB file inline
              // on the writer over and over (#1231's pathology — measured as
              // ~58% of the resolution phase on a 255k-ref repo). The valve
              // bounds WAL growth off-thread; runMaintenance does the final
              // fold and the finally restores the interval.
              priorAutocheckpoint = this.db.getWalAutocheckpoint();
              this.db.setWalAutocheckpoint(0);
              restoreAutocheckpoint = true;
              walValve = new WalCheckpointValve(
                this.db,
                undefined,
                undefined,
                options.verbose ? (m) => console.log(`[wal-valve] ${m}`) : undefined
              );
              walValve.start();
            } catch { /* keep current mode; resolution still works sequentially */ }
          }

          options.onProgress?.({
            phase: 'resolving',
            current: 0,
            total: unresolvedCount,
          });

          const tResolve = Date.now();
          await this.resolveReferencesBatched(
            (current, total) => {
              options.onProgress?.({
                phase: 'resolving',
                current,
                total,
              });
            },
            (done, totalPasses) => {
              options.onProgress?.({
                phase: 'linking',
                current: done,
                total: totalPasses,
              });
            },
            walValve ? () => walValve!.backpressure() : undefined
          );
          if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] resolution: ${Date.now() - tResolve}ms`);

          // Second pass: chained calls whose method lives on a supertype the
          // receiver conforms to (protocol-extension / inherited / default-
          // interface). Needs the implements/extends edges the main pass just
          // built, so it runs after resolution (#750).
          const tChained = Date.now();
          await this.resolver.resolveChainedCallsViaConformance();
          if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[synth-timing] chainedConformance: ${Date.now() - tChained}ms`);
          // Same lifecycle for `this.<member>` callback registrations whose
          // member is inherited from a supertype (#808).
          const tDeferred = Date.now();
          await this.resolver.resolveDeferredThisMemberRefs();
          if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[synth-timing] deferredThisMember: ${Date.now() - tDeferred}ms`);
        }

        // Refresh planner stats + checkpoint the WAL after bulk writes.
        // Off-thread (worker connection): on a multi-GB index this is minutes
        // of IO, and inline it starved the #850 watchdog AFTER a fully
        // successful index. Never load-bearing for correctness.
        if (result.success && result.filesIndexed > 0) {
          const tMaint = Date.now();
          // Quiesce the valve first so its in-flight checkpoint and the
          // maintenance checkpoint don't contend for the checkpointer lock
          // (the loser would silently no-op and leave the WAL unfolded).
          if (walValve) { walValve.stop(); await walValve.drain(); }
          await this.db.runMaintenance();
          if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] maintenance: ${Date.now() - tMaint}ms`);
        }

        // The orchestrator only sees extraction-phase counts; resolution and
        // synthesizer edges (often >50% of the graph on JVM repos) come later.
        // Recompute against the DB so the CLI summary reports the true totals.
        if (result.success && result.filesIndexed > 0) {
          const tCount = Date.now();
          const after = this.queries.getNodeAndEdgeCount();
          if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] count-recompute: ${Date.now() - tCount}ms`);
          result.nodesCreated = after.nodes - before.nodes;
          result.edgesCreated = after.edges - before.edges;
        }

        // Stamp the index with the engine that built it, so `spannercg status`
        // and `spannercg upgrade` can recommend a re-index when the running
        // engine produces richer extraction than the one on disk. Only on a
        // real full index — a sync touches a subset, so it must NOT advance the
        // extraction stamp (the bulk would still be stale). See extraction-version.ts.
        if (result.success && result.filesIndexed > 0) {
          try {
            this.queries.setMetadata('indexed_with_version', CodeGraphPackageVersion);
            this.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION));
          } catch { /* metadata is advisory — never fail an index over it */ }
        }

        // Reconcile the scan's ground truth against what the pipeline
        // accounted for. A shortfall means files were silently dropped
        // (observed in the wild: a run under heavy load came up 37 files
        // short with no error) — record it and tell the user, don't let the
        // index pass as complete.
        try {
          if (!result.success) {
            this.queries.setMetadata('index_state', 'failed');
          } else {
            const accounted = result.filesIndexed + result.filesSkipped + result.filesErrored;
            const discovered = result.filesDiscovered;
            const shortfall = discovered !== undefined ? discovered - accounted : 0;
            if (discovered !== undefined && shortfall > 0) {
              this.queries.setMetadata('index_state', 'partial');
              this.queries.setMetadata('index_files_discovered', String(discovered));
              this.queries.setMetadata('index_files_accounted', String(accounted));
              result.errors.push({
                message: `Index is missing ${shortfall} of ${discovered} discovered files (indexed ${result.filesIndexed}, skipped ${result.filesSkipped}, errored ${result.filesErrored}). The index is PARTIAL — re-run \`spannercg index\`.`,
                severity: 'warning',
                code: 'index_partial',
              });
            } else {
              this.queries.setMetadata('index_state', 'complete');
              if (discovered !== undefined) {
                this.queries.setMetadata('index_files_discovered', String(discovered));
                this.queries.setMetadata('index_files_accounted', String(accounted));
              }
            }
          }
        } catch { /* metadata is advisory — never fail an index over it */ }

        return result;
      } finally {
        // Restore the auto-checkpoint interval AFTER the fold-up above so the
        // next ordinary write doesn't inherit a giant inline checkpoint. On
        // the error path the WAL may still be large; correctness is unchanged
        // (SQLite replays the WAL on the next open) and the follow-up write
        // that folds it is the known cost of a failed run.
        if (walValve) { walValve.stop(); await walValve.drain(); }
        if (deferWal || restoreAutocheckpoint) {
          try { this.db.setWalAutocheckpoint(priorAutocheckpoint); } catch { /* connection may be closing */ }
        }
        if (fastInit) {
          // Back to the durable defaults; journal_mode=WAL folds the MEMORY
          // journal state into a normal WAL-mode database file.
          try {
            this.db.getDb().pragma('synchronous = NORMAL');
            this.db.getDb().pragma('journal_mode = WAL');
          } catch { /* connection may be closing */ }
        }
        this.fileLock.release();
      }
    });
  }

  /**
   * Index specific files
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    return this.indexMutex.withLock(async () => {
      try {
        this.fileLock.acquire();
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }
      try {
        return this.orchestrator.indexFiles(filePaths);
      } finally {
        this.fileLock.release();
      }
    });
  }

  /**
   * Sync with current file state (incremental update)
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async sync(options: IndexOptions = {}): Promise<SyncResult> {
    if (this.attachMode) {
      throw new Error('This project is ATTACHED to the remote codebase knowledge (read-only). Indexing runs from a writer clone (one with a .spannercg/ directory); this clone only serves reads.');
    }
    return this.indexMutex.withLock(async () => {
      // Reset BEFORE acquiring the lock: a lock-contended sync returns early
      // without applying any overlay and must never vouch for SCIP.
      this.runCarriedScip = false;
      if (hasScipInput(options.scipIndexPath)) {
        const { validateScipInputs } = await import('./extraction/scip-adapter');
        validateScipInputs(options.scipIndexPath);
      }
      try {
        this.fileLock.acquire();
      } catch {
        return { filesChecked: 0, filesAdded: 0, filesModified: 0, filesRemoved: 0, nodesUpdated: 0, durationMs: 0 };
      }
      // Defer WAL auto-checkpointing for the whole incremental run, exactly
      // as indexAll does for the bulk path (#1231): sync's store loop and its
      // resolution passes churn the same FTS + secondary-index hot pages, and
      // at the default 1000-page cadence the inline checkpoints re-write them
      // over and over — on HDD-class storage a 7-file sync took 2 minutes at
      // 0-2% CPU (#1248). The cost scales with the EXISTING database size,
      // not the change size, so small syncs on big indexes hurt most. The
      // valve bounds WAL growth off-thread; runMaintenance at the end does
      // the final fold-up before the interval is restored in the finally.
      // Same kill switch as indexAll: SPANNERCG_NO_WAL_DEFER=1. Idle valve
      // cost is one timer, so watcher-frequency syncs stay cheap.
      const deferWal = process.env.SPANNERCG_NO_WAL_DEFER !== '1' && this.db.getJournalMode() === 'wal';
      let walValve: WalCheckpointValve | null = null;
      let priorAutocheckpoint = 1000;
      if (deferWal) {
        priorAutocheckpoint = this.db.getWalAutocheckpoint();
        this.db.setWalAutocheckpoint(0);
        walValve = new WalCheckpointValve(
          this.db,
          resolveWalValveMb(process.env.SPANNERCG_WAL_VALVE_MB, this.db.getDbFileSizeBytes()),
          undefined,
          options.verbose ? (m) => console.log(`[wal-valve] ${m}`) : undefined
        );
        walValve.start();
      }
      try {
        // Captured BEFORE the sync runs: the sync's own incremental writes
        // populate vocab rows for the files it touches, so an end-of-sync
        // emptiness check would see "non-empty" and skip the backfill forever,
        // leaving every unchanged file's names unsegmented.
        const vocabWasEmpty = (() => {
          try { return this.queries.isNameSegmentVocabEmpty(); } catch { return false; }
        })();

        const result = await this.orchestrator.sync(options.onProgress, options.paths);

        // Marker-first SCIP memo invalidation: ANY sync that re-extracted or
        // removed files (with or without --scip) drops `scip_corpus_hash`
        // before anything else can fail, so an interrupted run (Ctrl-C, crash,
        // overlay error) never leaves a stamp vouching for SCIP edges it has
        // already invalidated. A `--scip` run re-stamps it marker-last after
        // its overlay fully applies; no-op syncs keep the stamp untouched.
        if (result.filesAdded > 0 || result.filesModified > 0 || result.filesRemoved > 0) {
          this.dropScipCorpusMemo();
        }

        // Fold the store phase's WAL BEFORE the post-store reads below
        // (resolution reads on the main thread) — same rationale as
        // indexAll's fold between store and resolution.
        if (walValve) await walValve.foldNow();

        // Cross-file finalization (e.g. NestJS RouterModule prefixes). Run on
        // every sync that touched files so edits to `app.module.ts` propagate
        // to controllers in unchanged files. The pass is idempotent and cheap
        // (regex over *.module.ts only).
        if (result.filesAdded > 0 || result.filesModified > 0) {
          this.resolver.runPostExtract();
        } else if (result.filesRemoved > 0) {
          // A pure-removal sync still resolves refs below — the deletion path
          // resurrects the removed file's incoming edges as pending refs
          // (#1240 removal case) and the orphan sweep consumes them. In a
          // long-lived process (daemon) the resolver's name caches were
          // warmed against the pre-removal graph; drop them so resolution
          // sees the post-removal state. (runPostExtract above clears caches
          // itself, so the changed-files branch is already covered.)
          this.resolver.clearCaches();
        }

        // SCIP overlay refresh (sync path). Runs BEFORE the resolution block
        // so covered files' re-created refs are consumed before the heuristic
        // name-matcher can re-guess them — without this, every sync of a
        // covered file would silently degrade its compiler-verified edges
        // back to guesses. Stateless by design: the overlay re-derives edges
        // from the artifact corpus against CURRENT node ids (identical rows
        // dedupe via INSERT OR IGNORE), so re-applying the whole corpus is
        // always safe and converges; there is no snapshot to maintain.
        // An artifact-only refresh (regenerated corpus, zero changed source
        // files) must ALSO re-apply the overlay: the corpus hash in metadata
        // is the tell (task #25). Without it, `sync --scip` with a fresh
        // artifact silently did nothing.
        const scipSupplied = hasScipInput(options.scipIndexPath);
        let corpusChanged = false;
        let corpusHash: string | null = null;
        if (scipSupplied) {
          try {
            const { hashScipInputs } = await import('./extraction/scip-adapter');
            corpusHash = hashScipInputs(options.scipIndexPath!);
            corpusChanged = this.queries.getMetadata('scip_corpus_hash') !== corpusHash;
          } catch {
            // Unreadable input — force entry into applyScipOverlay so the
            // error surfaces loudly instead of falling through to runCarriedScip = true.
            corpusChanged = true;
          }
        }
        if (scipSupplied && (corpusChanged || result.filesAdded > 0 || result.filesModified > 0 || result.filesRemoved > 0)) {
          const tScip = Date.now();
          const { applyScipOverlay } = await import('./extraction/scip-adapter');
          options.onProgress?.({ phase: 'applying-scip', current: 0, total: 0 });
          const scipStats = await applyScipOverlay(this.queries, options.scipIndexPath!, this.projectRoot,
            (current, total) => options.onProgress?.({ phase: 'applying-scip', current, total }));
          // Marker-last: stamp the corpus hash only after the overlay fully
          // applied. A death mid-overlay must leave the stamp stale so the
          // next sync re-applies the corpus instead of reporting "Already up
          // to date" over silently degraded edges (matches the index path).
          if (corpusHash !== null) {
            try { this.queries.setMetadata('scip_corpus_hash', corpusHash); } catch { /* advisory */ }
          }
          console.log(
            `SCIP overlay (sync): ${scipStats.edges} edges over ${scipStats.coveredFiles}/${scipStats.documents} documents — ` +
            `${scipStats.refsConsumed} refs consumed in ${Date.now() - tScip}ms`
          );
        }
        this.runCarriedScip = scipSupplied;

        // Resolve references if files were updated
        const filesChanged = result.filesAdded > 0 || result.filesModified > 0;
        if (filesChanged) {
          if (result.changedFilePaths) {
            // Scope resolution to changed files (git fast path — bounded set)
            const tRefLoad = Date.now();
            const unresolvedRefs = this.queries.getUnresolvedReferencesByFiles(result.changedFilePaths);
            if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] sync-ref-load: ${Date.now() - tRefLoad}ms (${unresolvedRefs.length} refs)`);

            options.onProgress?.({
              phase: 'resolving',
              current: 0,
              total: unresolvedRefs.length,
            });

            this.resolver.resolveAndPersist(unresolvedRefs, (current, total) => {
              options.onProgress?.({
                phase: 'resolving',
                current,
                total,
              });
            });

            // Retry previously-failed refs the changed files may now satisfy
            // (#1240). Scoped resolution above only re-resolves refs FROM the
            // changed files — but when a changed file gains an export/symbol,
            // refs in UNCHANGED files that failed against the old graph can
            // now resolve, and nothing else ever revisits them (their rows
            // were parked as status='failed' by an earlier completed pass).
            // Look them up by the symbol names the changed files now carry
            // and re-resolve just that set. On a sync where no failed ref
            // matches, this is one indexed lookup.
            const tRetry = Date.now();
            const retryable = this.queries.getRetryableFailedReferences(
              this.queries.getNodeNamesByFiles(result.changedFilePaths)
            );
            if (retryable.length > 0) {
              options.onProgress?.({
                phase: 'resolving',
                current: 0,
                total: retryable.length,
              });
              await this.resolver.resolveAndPersistListYielding(retryable);
              options.onProgress?.({
                phase: 'resolving',
                current: retryable.length,
                total: retryable.length,
              });
            }
            if (process.env.SPANNERCG_SYNTH_TIMINGS) console.error(`[phase-timing] sync-failed-ref-retry: ${Date.now() - tRetry}ms (${retryable.length} refs)`);
          } else {
            // No git info — use batched resolution to avoid OOM
            const unresolvedCount = this.queries.getUnresolvedReferencesCount();

            options.onProgress?.({
              phase: 'resolving',
              current: 0,
              total: unresolvedCount,
            });

            await this.resolveReferencesBatched(
              (current, total) => {
                options.onProgress?.({
                  phase: 'resolving',
                  current,
                  total,
                });
              },
              (done, totalPasses) => {
                options.onProgress?.({
                  phase: 'linking',
                  current: done,
                  total: totalPasses,
                });
              }
            );
          }
        }

        // Orphan sweep (#1187). A resolution pass that dies mid-run — the #850
        // daemon liveness watchdog's SIGKILL (#1122), Ctrl-C, a crash — leaves
        // the refs it never reached in unresolved_refs, and the git-scoped fast
        // path above never revisits them (it reads only the changed files'
        // rows). Those files' call edges were then missing PERMANENTLY, with
        // nothing to see except a too-small blast radius, until a full
        // re-index. A completed pass takes every row it processed out of the
        // PENDING set (resolved rows are deleted, unresolvable ones parked as
        // status='failed' for the #1240 retry above), so any pending row now
        // is such an orphan — or a row from an older engine's scoped pass.
        // Grind them down with the batched resolver; this also makes a bare
        // `spannercg sync` the recovery command for a wedged index. On a
        // healthy index this is one COUNT query.
        // Re-binding invalidation (the multi-snapshot oracle finding, #26):
        // names the changed files provide can change the WINNER for an
        // ambiguous reference in an UNCHANGED file — a fresh index re-judges
        // every guess against the current graph, so sync must too. Matching
        // name-guessed edges are deleted and resurrected as pending refs; the
        // orphan sweep below re-resolves them. Their source files join the
        // durable push dirty-set, since their fingerprints didn't change.
        let rebindState: {
          rb: ReturnType<QueryBuilder['rebindNameMatchedEdges']>;
          priorDirty: Set<string>;
          priorDeleted: unknown[];
        } | null = null;
        if (result.changedFilePaths && result.changedFilePaths.length > 0) {
          const tRebind = Date.now();
          // Population gate: re-judge ONLY names whose candidate population
          // actually changed (nodes added/removed, kind/qualified-name
          // shifts). A comment-only edit yields an empty set and skips the
          // whole pass — measured 12-19 min at IntelliJ tier-2000 with
          // 99.7%+ of re-binds reconciling identical. Fallback to the
          // unfiltered name set if the collector was unavailable.
          const rebindNames = result.changedNames ?? this.queries.getNodeNamesByFiles(result.changedFilePaths);
          if (result.changedNames && rebindNames.length === 0) {
            tlog('[push-timing] re-binding: no name populations changed — skipped');
          }
          const rb = this.queries.rebindNameMatchedEdges(
            rebindNames,
            result.changedFilePaths
          );
          if (rb.rebound > 0) {
            console.log(`re-binding: ${rb.rebound} name-matched edges from ${rb.dirtyFiles.length} unchanged files re-resolved in ${Date.now() - tRebind}ms`);
            try {
              const priorDirty = new Set<string>(JSON.parse(this.queries.getMetadata('push_dirty_files') ?? '[]') as string[]);
              const priorDeleted = JSON.parse(this.queries.getMetadata('push_dirty_deleted') ?? '[]') as unknown[];
              // Pessimistic first — the dirty-set is a crash-safe TODO
              // marker, so every re-bound owner is marked before resolution
              // runs; the post-sweep reconciliation below shrinks it to the
              // owners whose edges actually changed.
              const all = new Set(priorDirty);
              for (const f of rb.dirtyFiles) all.add(f);
              this.queries.setMetadata('push_dirty_files', JSON.stringify([...all].sort()));
              // Exact stale identities, for the stateless writer's pre-push
              // re-hydration of dirty files (see hydrateDirtyFilesForPush).
              this.queries.setMetadata('push_dirty_deleted', JSON.stringify([...priorDeleted, ...rb.deleted]));
              rebindState = { rb, priorDirty, priorDeleted };
            } catch { /* dirty-set is a push optimization aid; never fail sync */ }
          }
        }

        const orphanCount = this.queries.getUnresolvedReferencesCount();
        if (orphanCount > 0) {
          options.onProgress?.({
            phase: 'resolving',
            current: 0,
            total: orphanCount,
          });

          await this.resolveReferencesBatched(
            (current, total) => {
              options.onProgress?.({
                phase: 'resolving',
                current,
                total,
              });
            },
            (done, totalPasses) => {
              options.onProgress?.({
                phase: 'linking',
                current: done,
                total: totalPasses,
              });
            }
          );
        }

        // Dirty-set reconciliation: the pessimistic marking above assumed
        // every re-bound edge changed its owner's slab, but most heuristic
        // re-resolutions are idempotent — the edge returns with the SAME
        // identity, proving the owner's slab (and its remote copy) never
        // changed. Keep only owners with at least one edge that did NOT
        // round-trip identically. Measured: a 5-file touch on django-sync
        // re-pushed 734 files under pure pessimism (24% of the graph);
        // reconciliation bounds the push to the files that actually differ.
        if (rebindState) {
          try {
            const { rb, priorDirty, priorDeleted } = rebindState;
            const stillDirty = new Set<string>();
            for (const d of rb.deleted) {
              if (stillDirty.has(d.sourceFile)) continue;
              if (!this.queries.edgeExistsByIdentity(d.source, d.target, d.kind, d.line, d.col)) {
                stillDirty.add(d.sourceFile);
              }
            }
            const finalDirty = new Set(priorDirty);
            for (const f of stillDirty) finalDirty.add(f);
            this.queries.setMetadata('push_dirty_files', JSON.stringify([...finalDirty].sort()));
            this.queries.setMetadata('push_dirty_deleted', JSON.stringify([
              ...priorDeleted, ...rb.deleted.filter((d) => stillDirty.has(d.sourceFile)),
            ]));
            const cleared = rb.dirtyFiles.length - stillDirty.size;
            if (cleared > 0) {
              console.log(`re-binding reconciliation: ${cleared}/${rb.dirtyFiles.length} re-bound files came back identical — not re-pushed`);
            }
          } catch { /* over-marked dirty set stays — safe, just extra push work */ }
        }

        if (filesChanged || orphanCount > 0) {
          // Second pass: chained calls whose method lives on a supertype the
          // receiver conforms to (protocol-extension / inherited). Needs the
          // implements/extends edges built above (#750).
          await this.resolver.resolveChainedCallsViaConformance();
          // Same lifecycle for `this.<member>` callback registrations whose
          // member is inherited from a supertype (#808).
          await this.resolver.resolveDeferredThisMemberRefs();
        }

        // Scoped interface-impl re-synthesis. A full index runs the callback
        // synthesis passes after resolution; sync historically ran none, so a
        // new implementation class got no bridges from unchanged supertypes,
        // a changed supertype file lost every outgoing bridge, and a class
        // that dropped an `implements` kept stale ones (measured: 221 missing
        // bridges after one real week of Spring history). Re-bridge exactly
        // the families the changed files touch, mirroring full-index output.
        if (result.changedFilePaths && result.changedFilePaths.length > 0) {
          try {
            const tBridge = Date.now();
            const { resynthesizeInterfaceImplForFiles } = await import('./resolution/callback-synthesizer');
            const st = await resynthesizeInterfaceImplForFiles(this.queries, result.changedFilePaths);
            if (st.computed > 0 || st.removed > 0) {
              console.log(
                `interface-impl bridges (sync): ${st.computed} computed over ${st.pairs} pairs, ` +
                `${st.removed} stale removed in ${Date.now() - tBridge}ms`
              );
            }
          } catch { /* synthesis is additive and optional — never fail a sync on it */ }
        }

        // Refresh planner stats + checkpoint the WAL after bulk writes.
        // Off-thread — see indexAll's call site.
        if (filesChanged || result.filesRemoved > 0 || orphanCount > 0) {
          await this.db.runMaintenance();
        }

        // Heal the segment vocabulary on indexes built before the table
        // existed (upgrade path): incremental writes above only cover changed
        // files, so a vocab that was empty when this sync STARTED means the
        // bulk was never segmented — backfill it (INSERT OR IGNORE, so the
        // rows the sync just wrote are fine). Batched + yielding — sync can
        // run on the daemon's liveness-watchdog thread (#850/#1091).
        try {
          if (vocabWasEmpty && this.queries.getNodeAndEdgeCount().nodes > 0) {
            await this.rebuildNameSegmentVocab();
          }
        } catch { /* vocab is advisory — never fail a sync over it */ }

        return result;
      } finally {
        // Mirror indexAll's teardown: stop the valve, then restore the
        // auto-checkpoint interval (runMaintenance above already folded the
        // WAL on the success path; on the error path SQLite replays it on
        // the next open).
        if (walValve) { walValve.stop(); await walValve.drain(); }
        if (deferWal) {
          try { this.db.setWalAutocheckpoint(priorAutocheckpoint); } catch { /* connection may be closing */ }
        }
        this.fileLock.release();
      }
    });
  }

  /**
   * Check if an indexing operation is currently in progress
   */
  isIndexing(): boolean {
    return this.indexMutex.isLocked();
  }

  // ===========================================================================
  // File Watching
  // ===========================================================================

  /**
   * Start watching for file changes and auto-syncing.
   *
   * Uses native OS file events (FSEvents on macOS, inotify on Linux 19+,
   * ReadDirectoryChangesW on Windows) with debouncing to avoid thrashing.
   *
   * @param options - Watch options (debounce delay, callbacks)
   * @returns true if watching started successfully
   */
  watch(options: WatchOptions = {}): boolean {
    if (this.attachMode) return false; // nothing local to watch or sync
    if (this.watcher?.isActive()) return true;

    this.watcher = new FileWatcher(
      this.projectRoot,
      async (paths?: string[]) => {
        const result = await this.sync({ paths });
        // sync() returns this exact zero-shape iff it failed to acquire the
        // file lock (a real empty sync always has filesChecked > 0 because
        // scanDirectory ran). Surface that to the watcher as a typed error
        // so it keeps pendingFiles + reschedules instead of clearing them
        // (#449).
        if (result.filesChecked === 0 && result.durationMs === 0) {
          throw new LockUnavailableError();
        }
        const filesChanged = result.filesAdded + result.filesModified + result.filesRemoved;
        return { filesChanged, durationMs: result.durationMs };
      },
      options
    );

    return this.watcher.start();
  }

  /**
   * Stop watching for file changes.
   */
  unwatch(): void {
    if (this.watcher) {
      this.watcher.stop();
      this.watcher = null;
    }
  }

  /**
   * Check if the file watcher is active.
   */
  isWatching(): boolean {
    return this.watcher?.isActive() ?? false;
  }

  /**
   * True once live watching has permanently degraded (OS watch-resource
   * exhaustion, or a write lock held past the retry budget) and auto-sync is
   * disabled until the next {@link watch} call. Distinct from `!isWatching()`:
   * a stopped/never-started watcher is inactive but NOT degraded. MCP tools use
   * this to surface a whole-index "results may be stale" notice, since
   * `getPendingFiles()` goes empty once watching stops (#876).
   */
  isWatcherDegraded(): boolean {
    return this.watcher?.isDegraded() ?? false;
  }

  /** The reason live watching degraded, or null if it is healthy (#876). */
  getWatcherDegradedReason(): string | null {
    return this.watcher?.getDegradedReason() ?? null;
  }

  /**
   * Files seen by the file watcher since the last successful sync —
   * the per-file "stale" signal MCP tools attach to responses so an agent
   * can fall back to {@link Read} for just the affected file without
   * waiting for a debounced sync to complete (issue #403).
   *
   * Returns an empty list when the watcher isn't active, or no events have
   * arrived. Each entry includes `firstSeenMs` and `lastSeenMs` (wall-clock
   * `Date.now()` values) so callers can render "edited Nms ago", plus an
   * `indexing` flag indicating whether the in-flight sync (if any) will
   * absorb that file.
   */
  getPendingFiles(): PendingFile[] {
    return this.watcher?.getPendingFiles() ?? [];
  }

  /**
   * Resolves once the file watcher has installed its watch set. Useful for
   * tests that need a deterministic boundary before asserting on
   * `getPendingFiles()`. Resolves immediately when no watcher is active.
   */
  waitUntilWatcherReady(timeoutMs?: number): Promise<void> {
    return this.watcher ? this.watcher.waitUntilReady(timeoutMs) : Promise.resolve();
  }

  /**
   * Get files that have changed since last index
   */
  getChangedFiles(): { added: string[]; modified: string[]; removed: string[] } {
    return this.orchestrator.getChangedFiles();
  }

  /**
   * Most recent index timestamp (ms since epoch) across all tracked files, or
   * null when nothing is indexed yet. Lets library consumers check index
   * freshness without shelling out to `spannercg status --json`. (#329)
   */
  async getLastIndexedAt(): Promise<number | null> {
    return this.store.getLastIndexedAt();
  }

  /**
   * Completeness of the last full index run. `'complete'` is the only good
   * state. `'indexing'` after the fact means a run was killed mid-index (OOM,
   * SIGKILL, liveness watchdog) and the on-disk index is truncated;
   * `'partial'` means the run finished but silently dropped files
   * (discovered > indexed+skipped+errored); `'failed'` means it reported
   * failure. `null` = index predates this marker. Surfaced by
   * `spannercg status`.
   */
  async getIndexState(): Promise<'indexing' | 'complete' | 'partial' | 'failed' | null> {
    const raw = await this.store.getMetadata('index_state');
    return raw === 'indexing' || raw === 'complete' || raw === 'partial' || raw === 'failed'
      ? raw
      : null;
  }

  /**
   * Which engine built the current index: the package version + extraction
   * version stamped at the last full `indexAll`. Either field is null for an
   * index built before stamping existed (treated as stale). See
   * `extraction-version.ts` and `isIndexStale()`.
   */
  async getIndexBuildInfo(): Promise<{ version: string | null; extractionVersion: number | null }> {
    const version = await this.store.getMetadata('indexed_with_version');
    const ev = await this.store.getMetadata('indexed_with_extraction_version');
    const parsed = ev != null ? parseInt(ev, 10) : NaN;
    return { version, extractionVersion: Number.isFinite(parsed) ? parsed : null };
  }

  /**
   * True when the on-disk index was built by an engine whose extraction is
   * older than the one now running — i.e. a re-index would add data a migration
   * can't backfill. False when there's no index yet (nothing to refresh) or the
   * stamp is current. This is the signal behind `spannercg status`'s re-index
   * hint and `spannercg upgrade`'s reminder.
   */
  async isIndexStale(): Promise<boolean> {
    if ((await this.store.getLastIndexedAt()) == null) return false;
    const { extractionVersion } = await this.getIndexBuildInfo();
    return extractionVersion == null || extractionVersion < EXTRACTION_VERSION;
  }

  /**
   * Extract nodes and edges from source code (without storing)
   */
  extractFromSource(filePath: string, source: string): ExtractionResult {
    return extractFromSource(filePath, source);
  }

  // ===========================================================================
  // Reference Resolution
  // ===========================================================================

  /**
   * Resolve unresolved references and create edges
   *
   * This method takes unresolved references from extraction and attempts
   * to resolve them using multiple strategies:
   * - Framework-specific patterns (React, Express, Laravel)
   * - Import-based resolution
   * - Name-based symbol matching
   */
  resolveReferences(onProgress?: (current: number, total: number) => void): ResolutionResult {
    // Get all unresolved references from the database
    const unresolvedRefs = this.queries.getUnresolvedReferences();
    return this.resolver.resolveAndPersist(unresolvedRefs, onProgress);
  }

  /**
   * Resolve references in batches to keep memory bounded on large codebases.
   * Processes chunks of unresolved refs, persisting results after each batch.
   */
  async resolveReferencesBatched(
    onProgress?: (current: number, total: number) => void,
    onSynthesisProgress?: (done: number, total: number) => void,
    // The WAL valve's writer-side backstop, threaded into the batch loop's
    // pool-idle boundaries. Without it the valve's only lever during
    // resolution is timer-driven passive checkpoints, which the pool's
    // continuous reads keep perpetually partial — the WAL then accretes the
    // whole phase's write volume (22GB on a 4.6GB DB at kernel scale).
    backpressure?: () => Promise<void> | null
  ): Promise<ResolutionResult> {
    return this.resolver.resolveAndPersistBatched(onProgress, undefined, onSynthesisProgress, {
      dbPath: this.db.getPath(),
      // Bulk-edge-load hooks: on big runs the resolver drops the non-unique
      // edge indexes for the batch loop and recreates them before synthesis
      // (which reads kind-keyed). Concurrent readers (a daemon serving this
      // project mid-index) stay CORRECT during the window — target/kind reads
      // just degrade to scans until the recreate.
      bulkEdgeLoad: {
        begin: () => this.db.beginBulkEdgeLoad(),
        end: () => this.db.endBulkEdgeLoad(),
      },
      refIndexLoad: {
        begin: () => this.db.beginBulkRefLoad(),
        end: () => this.db.endBulkRefLoad(),
      },
      backpressure,
    });
  }

  /**
   * References extracted but never attempted by a resolution pass. Zero on a
   * healthy index — a completed pass consumes every pending row (resolving it
   * or parking it as failed, #1240). Non-zero at rest means a pass was
   * interrupted mid-run (killed indexer, crash — #1187), so some files' call
   * edges are missing; the next `sync` sweeps them.
   */
  async getPendingReferenceCount(): Promise<number> {
    return this.store.getUnresolvedReferencesCount();
  }

  /**
   * Get detected frameworks in the project
   */
  getDetectedFrameworks(): string[] {
    return this.attachMode ? [] : this.resolver.getDetectedFrameworks();
  }

  /**
   * Re-initialize the resolver (useful after adding new files)
   */
  reinitializeResolver(): void {
    this.resolver.initialize();
  }

  // ===========================================================================
  // Graph Statistics
  // ===========================================================================

  /**
   * Get statistics about the knowledge graph
   */
  async getStats(): Promise<GraphStats> {
    const stats = await this.store.getStats();
    if (!this.attachMode) {
      stats.dbSizeBytes = this.db.getSize();
      stats.walSizeBytes = this.db.getWalSizeBytes();
    }
    return stats;
  }

  /**
   * Active SQLite backend for this project's connection (`node-sqlite` — Node's
   * built-in real-SQLite module). Surfaced via `spannercg status` and the
   * `spannercg_status` MCP tool alongside the effective journal mode.
   */
  getBackend(): import('./db').SqliteBackend | 'spanner' {
    return this.attachMode ? 'spanner' : this.db.getBackend();
  }

  /**
   * The journal mode actually in effect ('wal', 'delete', …). 'wal' means
   * readers never block on a concurrent writer; anything else means they can,
   * which is the precondition for the "database is locked" failures in issue
   * #238. Surfaced via `spannercg status` and the `spannercg_status` MCP tool.
   */
  getJournalMode(): string {
    return this.attachMode ? 'n/a' : this.db.getJournalMode();
  }

  // ===========================================================================
  // Node Operations
  // ===========================================================================

  /**
   * Get a node by ID
   */
  async getNode(id: string): Promise<Node | null> {
    return this.store.getNodeById(id);
  }

  /**
   * Get all nodes in a file
   */
  async getNodesInFile(filePath: string): Promise<Node[]> {
    return this.store.getNodesByFile(filePath);
  }

  /**
   * The references whose last name segment is `name` that the resolver could not
   * tie to any definition (`x.update()` on a receiver it could not type), at most
   * `limit`, plus how many there are. Null on a remote index, which has no index
   * on the name: the lookup would read the whole table.
   */
  async getUnlinkedReferencesNamed(name: string, limit: number): Promise<{ refs: UnresolvedReference[]; total: number } | null> {
    return this.attachMode ? null : this.queries.getFailedReferences({ tail: name }, limit);
  }

  /** As {@link getUnlinkedReferencesNamed}, for references written exactly as one of `names` (`binding.Query`). */
  async getUnlinkedReferencesWritten(names: readonly string[], limit: number): Promise<UnresolvedReference[] | null> {
    return this.attachMode ? null : this.queries.getFailedReferences({ names }, limit).refs;
  }

  /** As {@link getUnlinkedReferencesNamed}, for the imports of `name` that were not resolved. */
  async getUnlinkedImportsNamed(name: string, limit: number): Promise<UnresolvedReference[] | null> {
    return this.attachMode ? null : this.queries.getFailedReferences({ tail: name }, limit, true).refs;
  }

  /**
   * Nodes of MANY files, grouped by file (batched `getNodesInFile`). One round
   * trip on a network backend; on a local one, a prepared statement per file.
   */
  async getNodesInFilesBatched(filePaths: readonly string[]): Promise<Map<string, Node[]>> {
    const paths = [...new Set(filePaths)];
    const grouped = new Map<string, Node[]>(paths.map((p) => [p, []]));
    if (paths.length === 0) return grouped;
    const store = this.store as unknown as { getNodesByFilePaths?: (p: string[]) => Promise<Node[]> };
    const nodes = typeof store.getNodesByFilePaths === 'function'
      ? await store.getNodesByFilePaths(paths)
      : (await Promise.all(paths.map((p) => this.store.getNodesByFile(p)))).flat();
    // The stores order these differently; callers need one order.
    nodes.sort((a, b) => a.startLine - b.startLine || (a.id < b.id ? -1 : 1));
    for (const n of nodes) grouped.get(n.filePath)?.push(n);
    return grouped;
  }

  /**
   * Get all nodes of a specific kind
   */
  async getNodesByKind(kind: Node['kind']): Promise<Node[]> {
    return this.store.getNodesByKind(kind);
  }

  /**
   * Get ALL nodes with an exact name (direct index lookup, not FTS-ranked/capped).
   * Used to enumerate every overload of a heavily-overloaded name so the specific
   * definition the caller wants is never dropped below a search cut.
   */
  async getNodesByName(name: string): Promise<Node[]> {
    return this.store.getNodesByName(name);
  }

  /** Nodes whose name starts with `prefix` (index range scan, capped). */
  async getNodesByNamePrefix(prefix: string, limit = 20): Promise<Node[]> {
    return this.store.getNodesByNamePrefix(prefix, limit);
  }

  /**
   * Nodes whose name CONTAINS `substring` (LIKE scan, ASCII-case-insensitive,
   * shortest-first). The camel-infix lookup FTS can't do — `profileInfo`
   * inside `getProfileInfoV2` is one FTS token (#1196).
   */
  async getNodesByNameSubstring(
    substring: string,
    options: { kinds?: NodeKind[]; limit?: number; excludePrefix?: boolean } = {}
  ): Promise<Node[]> {
    const results = await this.store.findNodesByNameSubstring(substring, options);
    return results.map((r) => r.node);
  }

  /**
   * Search nodes by text
   */
  async searchNodes(query: string, options?: SearchOptions): Promise<SearchResult[]> {
    return this.store.searchNodes(query, options);
  }

  /**
   * Graph-derived prompt matching for the front-load hook's MEDIUM tier:
   * which indexed symbols do these prose words name? "state machine des
   * commandes" → `OrderStateMachine`, in any human language whose technical
   * nouns are Latin script — no keyword list involved.
   *
   * Precision comes from the repo's own naming statistics, not vocabulary:
   * - CO-OCCURRENCE: ≥2 words that are segments of the SAME name ("state" +
   *   "machine" → OrderStateMachine) is strong evidence and always qualifies.
   * - RARITY: a single matched word qualifies only when its segment is
   *   discriminative here (≤ {@link SEGMENT_RARITY_CEILING} distinct names) —
   *   "checkout" in a shop backend yes, "state" in a react app no.
   * Every candidate is re-verified against `nodes` before being returned
   * (vocab rows are proposals; deletions leave orphans by design), so a
   * returned symbol is guaranteed to exist right now.
   */
  async getSegmentMatches(words: string[], limit: number = 6): Promise<SegmentMatch[]> {
    if (words.length === 0) return [];
    // Variant → original word (plural folding), for coverage accounting.
    const variantToWord = new Map<string, string>();
    for (const word of words) {
      for (const variant of segmentLookupVariants(word)) {
        if (!variantToWord.has(variant)) variantToWord.set(variant, word);
      }
    }
    const variants = [...variantToWord.keys()];

    // Tier A: co-occurrence. The SQL folds variants back to their original
    // word (#1146), so minWords=2 means two distinct PROMPT WORDS — a name
    // matching both `service` and `services` can't tie with (or crowd past
    // the LIMIT) a genuine two-word match. The JS re-check below recomputes
    // the fold from live segments as the honesty layer.
    const variantPairs = [...variantToWord.entries()].map(([segment, word]) => ({ segment, word }));
    const candidates: Array<{ name: string; matchedWords: Set<string> }> = [];
    for (const hit of await this.store.getSegmentCoOccurrence(variantPairs, 2, 24)) {
      const matched = this.wordsMatchingName(hit.name, variantToWord);
      if (matched.size >= 2) candidates.push({ name: hit.name, matchedWords: matched });
    }

    // Tier B: single rare word. Only when co-occurrence found nothing — a
    // co-occurring name is categorically stronger evidence — and under
    // stricter rules, because one word is thin: the word must be ≥5 chars
    // (measured FPs: "this", "typo"); the segment must appear in AT LEAST TWO
    // names (a concept the codebase is about clusters across names —
    // CheckoutService/CheckoutController — while a prose coincidence is a
    // singleton: measured FP "deploy to PRODUCTION" → the one name
    // matchesNonProductionDir); and the candidate name must have ≥2 segments
    // (a bare common verb matching a bare function name — "write" → `write` —
    // is prose coincidence, not the user naming a symbol).
    if (candidates.length === 0) {
      const singleWordVariants = variants.filter((v) => variantToWord.get(v)!.length >= 5);
      const counts = await this.store.getSegmentNameCounts(singleWordVariants);
      const rare = [...counts.entries()]
        .filter(([, n]) => n >= 2 && n <= CodeGraph.SEGMENT_RARITY_CEILING)
        .sort((a, b) => a[1] - b[1])
        .slice(0, 2);
      for (const [variant] of rare) {
        const word = variantToWord.get(variant)!;
        for (const name of await this.store.getNamesForSegment(variant, 12)) {
          if (splitIdentifierSegments(name).length < 2) continue;
          candidates.push({ name, matchedWords: new Set([word]) });
        }
      }
    }

    // Verify against nodes (the honesty gate) and pick a representative
    // definition per name. A name whose only nodes are file/import kind has
    // no real definition to point at — surfacing the import statement instead
    // reads as a matched symbol but isn't one (#1144) — so it's skipped, the
    // same way an orphaned vocab row is. (Import names no longer enter the
    // vocab at write time, but rows written before that exclusion persist
    // until the next full index.)
    const out: SegmentMatch[] = [];
    const seen = new Set<string>();
    candidates.sort((a, b) => b.matchedWords.size - a.matchedWords.size || a.name.length - b.name.length);
    for (const candidate of candidates) {
      if (out.length >= limit) break;
      if (seen.has(candidate.name)) continue;
      seen.add(candidate.name);
      const nodes = await this.store.getNodesByName(candidate.name);
      if (nodes.length === 0) continue; // orphaned vocab row — name no longer exists
      const rep = nodes.find((n) => n.kind !== 'file' && n.kind !== 'import');
      if (!rep) continue; // no real definition — don't surface an import/file as one
      out.push({
        name: candidate.name,
        kind: rep.kind,
        filePath: rep.filePath,
        startLine: rep.startLine ?? 0,
        matchedWords: [...candidate.matchedWords].sort(),
      });
    }
    return out;
  }

  /** A single word ("state") can match hundreds of names in a big repo — that
   *  is noise, not signal. Ceiling for the single-word tier; co-occurrence is
   *  exempt because two words on one name is already discriminative. */
  private static readonly SEGMENT_RARITY_CEILING = 25;

  /** Which of the prompt's original words match `name`'s segments (via
   *  variants). Segments are recomputed in JS — a name-keyed vocab lookup
   *  would scan the (segment, name) primary key. */
  private wordsMatchingName(name: string, variantToWord: Map<string, string>): Set<string> {
    const segments = new Set(splitIdentifierSegments(name));
    const matched = new Set<string>();
    for (const [variant, word] of variantToWord) {
      if (segments.has(variant)) matched.add(word);
    }
    return matched;
  }

  /**
   * One-shot upgrade heal for callers that open the graph WITHOUT syncing —
   * concretely the prompt hook, whose MEDIUM tier reads the segment
   * vocabulary: a database migrated from before the vocab table existed
   * starts with it empty, and the only other backfill lives inside `sync()`,
   * which such callers never run (#1142). Returns true when the vocab is
   * usable (already populated — the overwhelmingly common one-SELECT case —
   * or healed here); false when it isn't (empty graph, or another process
   * holds the index lock — that process's own sync heals it).
   */
  async healSegmentVocabIfEmpty(): Promise<boolean> {
    if (this.attachMode) return true; // the writer's push populates the vocab
    const empty = (() => {
      try { return this.queries.isNameSegmentVocabEmpty(); } catch { return false; }
    })();
    if (!empty) return true;
    if (this.queries.getNodeAndEdgeCount().nodes === 0) return false;
    return this.indexMutex.withLock(async () => {
      try {
        this.fileLock.acquire();
      } catch {
        return false; // an index/sync is running — it backfills the vocab itself
      }
      try {
        if (!this.queries.isNameSegmentVocabEmpty()) return true; // raced: healed meanwhile
        await this.rebuildNameSegmentVocab();
        return true;
      } finally {
        this.fileLock.release();
      }
    });
  }

  /**
   * Rebuild the segment vocabulary from the current graph, batched and
   * yielding — the upgrade-heal path for indexes built before the vocab table
   * existed. Runs inside the index mutex/lock (sync and
   * healSegmentVocabIfEmpty hold them).
   */
  private async rebuildNameSegmentVocab(): Promise<void> {
    const maybeYield = createYielder();
    const BATCH = 2000;
    for (let offset = 0; ; offset += BATCH) {
      const names = this.queries.getDistinctNodeNames(BATCH, offset);
      if (names.length === 0) break;
      this.queries.insertNameSegmentsBatch(names);
      await maybeYield();
    }
  }

  /**
   * Normalized project-name tokens (go.mod / package.json / repo dir) used to
   * down-weight the non-discriminative project name in search ranking (#720).
   * Exposed so explore can exclude it from the PascalCase type-disambiguation
   * bias, which would otherwise pull overloaded tokens toward whichever stack
   * embeds the project name.
   */
  getProjectNameTokens(): Set<string> {
    return this.attachMode
      ? this.spannerStore!.getProjectNameTokens()
      : this.queries.getProjectNameTokens();
  }

  /**
   * Find the project's "primary route file" — the file with the densest
   * concentration of framework-emitted `route` nodes (≥3 routes, ≥30%
   * of all non-test routes). Used to inline the routing config in
   * `spannercg_explore` responses on small realworld template repos
   * (rails-realworld, laravel-realworld, drupal-admintoolbar, …) where
   * Glob+Read of `routes.rb`/`urls.py`/etc. otherwise beats spannercg.
   */
  async getTopRouteFile(): Promise<{ filePath: string; routeCount: number; totalRoutes: number } | null> {
    return this.store.getTopRouteFile();
  }

  /**
   * Build a URL → handler routing manifest from the index. Each entry
   * pairs a route node (URL + method) with its handler function/method
   * via the `references` edge that framework resolvers emit. Returns
   * null when fewer than 3 valid (non-test) routes exist.
   */
  async getRoutingManifest(limit?: number): Promise<{
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null> {
    return this.store.getRoutingManifest(limit);
  }

  // ===========================================================================
  // Edge Operations
  // ===========================================================================

  /**
   * Get outgoing edges from a node
   */
  async getOutgoingEdges(nodeId: string): Promise<Edge[]> {
    return this.store.getOutgoingEdges(nodeId);
  }

  /**
   * Adjacency for MANY nodes in one store call, grouped per node — the
   * batched replacement for `for (n of nodes) getOutgoingEdges(n.id)` loops.
   * One round trip on a network backend; identical results either way.
   */
  async getEdgesForNodesBatched(
    nodeIds: string[],
    direction: 'outgoing' | 'incoming'
  ): Promise<Map<string, Edge[]>> {
    const grouped = new Map<string, Edge[]>();
    for (const id of nodeIds) grouped.set(id, []);
    if (nodeIds.length === 0) return grouped;
    const edges = await this.store.getEdgesForNodes(nodeIds, direction);
    for (const e of edges) {
      grouped.get(direction === 'outgoing' ? e.source : e.target)?.push(e);
    }
    return grouped;
  }

  /** Many nodes by id in one store call (batched `getNode`). */
  async getNodesByIdsBatched(ids: string[]): Promise<Map<string, Node>> {
    return this.store.getNodesByIds(ids);
  }

  /**
   * Remote serving: warm the request memo with the closed working subgraph
   * around `anchorIds` (a few queries) so the traversal/render passes read
   * from memory instead of issuing per-node round trips. No-op on local
   * backends and when the store has no prefetch support.
   */
  async prefetchWorkingSet(anchorIds: string[]): Promise<number> {
    const store = this.store as unknown as { prefetchClosure?: (ids: string[]) => Promise<number> };
    if (typeof store.prefetchClosure !== 'function') return 0;
    return store.prefetchClosure(anchorIds).catch(() => 0);
  }

  /**
   * Remote serving: pre-load file records for `paths` in one round trip, so
   * the per-file drift check (#1474) in the render loop reads from the
   * request memo instead of issuing one `path = @p` query per rendered file.
   * No-op on local backends.
   */
  async prefetchFiles(paths: readonly string[]): Promise<void> {
    const store = this.store as unknown as { prefetchFiles?: (p: readonly string[]) => Promise<void> };
    if (typeof store.prefetchFiles !== 'function') return;
    await store.prefetchFiles(paths).catch(() => undefined);
  }

  /**
   * Remote serving: pre-load the 1-hop call neighbourhood of `ids` — every
   * incident edge, plus the node record of every neighbour — in a fixed 3
   * round trips (edges-out, edges-in, nodes).
   *
   * This exists because the expensive shape on a remote backend is not the
   * volume of rows, it's the number of SEQUENTIAL round trips. Several render
   * passes walk a candidate list with `await getCallers(id)` / `getCallees(id)`
   * / `getOutgoingEdges(id)` inside the loop; each await is a fresh ~50-90ms
   * hop that the request batcher's coalescing window cannot merge, because the
   * next call is only issued once the previous one resolves. Warming first
   * turns all of them into memo hits — the loops keep their exact semantics
   * (including edge ordering and the "first edge per node wins" dedup rule)
   * and simply stop touching the wire.
   *
   * No-op on local backends, where a per-node read is a sub-millisecond
   * prepared-statement call and the extra breadth would be pure waste.
   */
  async warmCallNeighborhood(ids: readonly string[]): Promise<void> {
    if (!this.attachMode || this.mirrorEngaged || ids.length === 0) return;
    // SIZE GUARDS (measured on vscode, 353k nodes): warming a mega-hub —
    // an interface with tens of thousands of implementers — pulls its whole
    // neighborhood as node records, hundreds of MB client-side, and the GC
    // stalls that follow freeze the event loop for minutes. Cap the anchor
    // set, and if the discovered neighborhood is huge, skip hydration: the
    // loops this warms fall back to on-demand batched reads, which fetch
    // only what they actually touch.
    const anchors = [...new Set(ids)].slice(0, 500);
    try {
      const edges = await this.store.getEdgesForNodes(anchors, 'both');
      const neighbors = new Set<string>();
      for (const e of edges) {
        neighbors.add(e.source);
        neighbors.add(e.target);
      }
      for (const id of anchors) neighbors.delete(id);
      if (neighbors.size > 0 && neighbors.size <= 8000) await this.store.getNodesByIds([...neighbors]);
    } catch {
      // Warming is an optimization only — a failure here must not fail the
      // request. The un-warmed path re-issues the reads and surfaces the error
      // (or succeeds) on its own.
    }
  }

  /**
   * Get incoming edges to a node
   */
  async getIncomingEdges(nodeId: string): Promise<Edge[]> {
    return this.store.getIncomingEdges(nodeId);
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  /**
   * Get a file record by path
   */
  async getFile(filePath: string): Promise<FileRecord | null> {
    return this.store.getFileByPath(filePath);
  }

  /**
   * Get all tracked files
   */
  async getFiles(): Promise<FileRecord[]> {
    return this.store.getAllFiles();
  }

  /**
   * Stored source bodies for the given paths (E3 / task #54) — the as-built
   * text a consumer with no local checkout needs. Only meaningful when serving
   * from Spanner (attach mode); a local SQLite graph returns an empty map (its
   * source lives on disk). A missing key means "no stored body" — the
   * SourceProvider then reads local disk or reports as-built-unavailable.
   */
  async getStoredFileContents(paths: string[]): Promise<Map<string, string>> {
    const s = this.store as unknown as { getFileContents?: (p: readonly string[]) => Promise<Map<string, string>> };
    if (typeof s.getFileContents !== 'function') return new Map();
    try {
      return await s.getFileContents(paths);
    } catch (err) {
      if (
        err instanceof SpannerBackendError &&
        Boolean((err as { omniHealthCode?: unknown }).omniHealthCode)
      ) {
        throw err;
      }
      return new Map();
    }
  }

  // ===========================================================================
  // Graph Query Methods
  // ===========================================================================

  /**
   * Get the context for a node (ancestors, children, references)
   *
   * Returns comprehensive context about a node including its containment
   * hierarchy, children, incoming/outgoing references, type information,
   * and relevant imports.
   *
   * @param nodeId - ID of the focal node
   * @returns Context object with all related information
   */
  async getContext(nodeId: string): Promise<Context> {
    return this.graphManager.getContext(nodeId);
  }

  /**
   * Traverse the graph from a starting node
   *
   * Uses breadth-first search by default. Supports filtering by edge types,
   * node types, and traversal direction.
   *
   * @param startId - Starting node ID
   * @param options - Traversal options
   * @returns Subgraph containing traversed nodes and edges
   */
  async traverse(startId: string, options?: TraversalOptions): Promise<Subgraph> {
    return this.traverser.traverseBFS(startId, options);
  }

  /**
   * Get the call graph for a function
   *
   * Returns both callers (functions that call this function) and
   * callees (functions called by this function) up to the specified depth.
   *
   * @param nodeId - ID of the function/method node
   * @param depth - Maximum depth in each direction (default: 2)
   * @returns Subgraph containing the call graph
   */
  async getCallGraph(nodeId: string, depth: number = 2): Promise<Subgraph> {
    return this.traverser.getCallGraph(nodeId, depth);
  }

  /**
   * Get the type hierarchy for a class/interface
   *
   * Returns both ancestors (types this extends/implements) and
   * descendants (types that extend/implement this).
   *
   * @param nodeId - ID of the class/interface node
   * @returns Subgraph containing the type hierarchy
   */
  async getTypeHierarchy(nodeId: string): Promise<Subgraph> {
    return this.traverser.getTypeHierarchy(nodeId);
  }

  /**
   * Find all usages of a symbol
   *
   * Returns all nodes that reference the specified symbol through
   * any edge type (calls, references, type_of, etc.).
   *
   * @param nodeId - ID of the symbol node
   * @returns Array of nodes and edges that reference this symbol
   */
  async findUsages(nodeId: string): Promise<Array<{ node: Node; edge: Edge }>> {
    return this.traverser.findUsages(nodeId);
  }

  /**
   * Get callers of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes that call this function
   */
  async getCallers(nodeId: string, maxDepth: number = 1): Promise<Array<{ node: Node; edge: Edge }>> {
    return this.traverser.getCallers(nodeId, maxDepth);
  }

  /**
   * Get callees of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes called by this function
   */
  async getCallees(nodeId: string, maxDepth: number = 1): Promise<Array<{ node: Node; edge: Edge }>> {
    return this.traverser.getCallees(nodeId, maxDepth);
  }

  /**
   * Calculate the impact radius of a node
   *
   * Returns all nodes that could be affected by changes to this node.
   *
   * @param nodeId - ID of the node
   * @param maxDepth - Maximum depth to traverse (default: 3)
   * @returns Subgraph containing potentially impacted nodes
   */
  async getImpactRadius(nodeId: string, maxDepth: number = 3): Promise<Subgraph> {
    return this.traverser.getImpactRadius(nodeId, maxDepth);
  }

  /**
   * Find the shortest path between two nodes
   *
   * @param fromId - Starting node ID
   * @param toId - Target node ID
   * @param edgeKinds - Edge types to consider (all if empty)
   * @returns Array of nodes and edges forming the path, or null if no path exists
   */
  async findPath(
    fromId: string,
    toId: string,
    edgeKinds?: Edge['kind'][]
  ): Promise<Array<{ node: Node; edge: Edge | null }> | null> {
    return this.traverser.findPath(fromId, toId, edgeKinds);
  }

  /**
   * Get ancestors of a node in the containment hierarchy
   *
   * @param nodeId - ID of the node
   * @returns Array of ancestor nodes from immediate parent to root
   */
  async getAncestors(nodeId: string): Promise<Node[]> {
    return this.traverser.getAncestors(nodeId);
  }

  /**
   * Get immediate children of a node
   *
   * @param nodeId - ID of the node
   * @returns Array of child nodes
   */
  async getChildren(nodeId: string): Promise<Node[]> {
    return this.traverser.getChildren(nodeId);
  }

  /**
   * Get dependencies of a file
   *
   * @param filePath - Path to the file
   * @returns Array of file paths this file depends on
   */
  async getFileDependencies(filePath: string): Promise<string[]> {
    return this.graphManager.getFileDependencies(filePath);
  }

  /**
   * Get dependents of a file
   *
   * @param filePath - Path to the file
   * @returns Array of file paths that depend on this file
   */
  async getFileDependents(filePath: string): Promise<string[]> {
    return this.graphManager.getFileDependents(filePath);
  }

  /**
   * Find circular dependencies in the codebase
   *
   * @returns Array of cycles, each cycle is an array of file paths
   */
  async findCircularDependencies(): Promise<string[][]> {
    return this.graphManager.findCircularDependencies();
  }

  /**
   * Find dead code (unreferenced symbols)
   *
   * @param kinds - Node kinds to check (default: functions, methods, classes)
   * @returns Array of unreferenced nodes
   */
  async findDeadCode(kinds?: Node['kind'][]): Promise<Node[]> {
    return this.graphManager.findDeadCode(kinds);
  }

  /**
   * Get complexity metrics for a node
   *
   * @param nodeId - ID of the node
   * @returns Object containing various complexity metrics
   */
  async getNodeMetrics(nodeId: string): Promise<{
    incomingEdgeCount: number;
    outgoingEdgeCount: number;
    callCount: number;
    callerCount: number;
    childCount: number;
    depth: number;
  }> {
    return this.graphManager.getNodeMetrics(nodeId);
  }

  // ===========================================================================
  // Context Building
  // ===========================================================================

  /**
   * Get the source code for a node
   *
   * Reads the file and extracts the code between startLine and endLine.
   *
   * @param nodeId - ID of the node
   * @returns Code string or null if not found
   */
  async getCode(nodeId: string): Promise<string | null> {
    return this.contextBuilder.getCode(nodeId);
  }

  /**
   * Find relevant subgraph for a query
   *
   * Combines semantic search with graph traversal to find the most
   * relevant nodes and their relationships for a given query.
   *
   * @param query - Natural language query describing the task
   * @param options - Search and traversal options
   * @returns Subgraph of relevant nodes and edges
   */
  async findRelevantContext(
    query: string,
    options?: FindRelevantContextOptions
  ): Promise<Subgraph> {
    return this.contextBuilder.findRelevantContext(query, options);
  }

  /**
   * Build context for a task
   *
   * Creates comprehensive context by:
   * 1. Running FTS search to find entry points
   * 2. Expanding the graph around entry points
   * 3. Extracting code blocks for key nodes
   * 4. Formatting output for Claude
   *
   * @param input - Task description (string or {title, description})
   * @param options - Build options (maxNodes, includeCode, format, etc.)
   * @returns TaskContext object or formatted string (markdown/JSON)
   */
  async buildContext(
    input: TaskInput,
    options?: BuildContextOptions
  ): Promise<TaskContext | string> {
    return this.contextBuilder.buildContext(input, options);
  }

  // ===========================================================================
  // Spanner push (writer mode — docs/design/spanner-backend.md §3.2)
  // ===========================================================================

  /**
   * Push the LOCAL graph to the shared Spanner database this repo publishes
   * to: env pin, else machine coordinates (`spannercg setup`) + the repo's
   * `repoId`, with the database name from the registry (derived `cg-<repoId>`
   * on first onboarding). Incremental by content hash; the first push creates
   * the database (schema included). Writer-mode only — an attached clone has
   * no local graph to push. A stateless sync passes `unloaded`, the files
   * whose rows its scratch does not hold; their remote rows are left alone.
   */
  async pushToSpanner(opts?: { noScip?: boolean; storeSource?: boolean; unloaded?: ReadonlySet<string> }): Promise<PushResult> {
    if (this.attachMode) {
      throw new Error('This clone is attached (read-only) — push runs from a writer clone.');
    }
    const target = await resolveWriterTarget(this.projectRoot);
    if (!target) {
      throw new Error(
        'No Spanner backend configured — run `spannercg setup` on this machine (or set SPANNERCG_SPANNER_INSTANCE + SPANNERCG_SPANNER_DATABASE, or SPANNERCG_SPANNER_BACKEND=omni), and bind the repo with `spannercg index`.'
      );
    }
    const cfg = target.cfg;
    if (!this.spannerStore) {
      const tOpen = Date.now();
      this.spannerStore = await openOrCreateSpannerStore(cfg);
      tlog(`[push-timing] graph store open: ${Date.now() - tOpen}ms`);
    }
    const raw = this.db.getDb() as unknown as { prepare(sql: string): { all(...a: unknown[]): unknown[] } };
    // Vouch for SCIP only if this instance's last run applied an artifact AND
    // the local corpus memo is still intact: any other local writer (e.g. the
    // MCP daemon's watcher or git-hook `sync --quiet`) that re-extracted files
    // since then has cleared it.
    let carriedScip = this.runCarriedScip;
    if (carriedScip) {
      try { carriedScip = Boolean(this.queries.getMetadata('scip_corpus_hash')); } catch { carriedScip = false; }
    }
    // Run-level SCIP guard: if the remote graph carries compiler-verified
    // coverage and THIS run did not supply `--scip`, refuse unless
    // `--no-scip-guard` acknowledges the downgrade for this run.
    await assertScipRunPolicy(this.spannerStore, {
      scipSupplied: carriedScip,
      acknowledged: opts?.noScip,
    });
    const regCfg = resolveRegistryTarget(this.projectRoot);
    if (!regCfg) {
      // No registry target (env pin with no repo identity): the original
      // single-target push, unchanged.
      return pushGraphToSpanner({
        raw, queries: this.queries, store: this.spannerStore, projectRoot: this.projectRoot,
        storeSource: opts?.storeSource, unloaded: opts?.unloaded,
      });
    }

    // Registry phase 3: both pushes run as ONE CLAIMED JOB (design §4.1/§4.6,
    // fused authorship — this process is master AND worker). The claim
    // wraps every remote write; local stages ran unclaimed because they
    // have zero remote residue by design.
    const { RegistryStore } = await import('./registry/registry-store');
    const { pushRegistry } = await import('./registry/registry-push');
    const { JobLedger, HeartbeatRunner, newJobId } = await import('./registry/job-ledger');
    const { gitHead, pushFileSlabs, localSlabContext, computePushDiff } = await import('./db/spanner-push');
    const { testSeam } = await import('./registry/test-seams');

    const tRegOpen = Date.now();
    const regStore = await RegistryStore.openOrCreate(regCfg);
    tlog(`[push-timing] registry store open: ${Date.now() - tRegOpen}ms`);
    const ledger = new JobLedger(regStore);
    let hb: InstanceType<typeof HeartbeatRunner> | null = null;
    let handle: import('./registry/job-ledger').JobHandle | null = null;
    let stage = 'CLAIM';
    try {
      const tEnsure = Date.now();
      await regStore.ensureRepo(regCfg.repoId, { graphDatabase: cfg.database });
      tlog(`[push-timing] ensure repo: ${Date.now() - tEnsure}ms`);
      const tAncestry = Date.now();
      const targetSha = gitHead(this.projectRoot);
      // F16 restored at the layer that HAS git topology (the registry cannot
      // order shas; the fused CLI can): refuse to move the shared graph to a
      // non-descendant of head_sha — a deliberate rollback goes through
      // drop-repo + index instead. Ancestry unknown (shallow clone, unrelated
      // history) → proceed: the guard is a footgun-catch, not a gate.
      const priorSha = await regStore.getRepoHeadSha(regCfg.repoId);
      if (priorSha && targetSha && priorSha !== targetSha) {
        const { execFileSync } = await import('child_process');
        try {
          execFileSync('git', ['merge-base', '--is-ancestor', priorSha, targetSha], {
            cwd: this.projectRoot, stdio: 'ignore', timeout: 5_000,
          });
        } catch (e) {
          const status = (e as { status?: number }).status;
          if (status === 1) {
            throw new Error(
              `Refusing to update the remote codebase knowledge: your current commit (${targetSha.slice(0, 12)}) is not a descendant ` +
              `of the commit it was built from (${priorSha.slice(0, 12)}) — updating would move everyone's codebase knowledge backwards. ` +
              `If this rollback is intended, rebuild from scratch: ` +
              `spannercg drop-repo ${regCfg.repoId}  then  spannercg index.`
            );
          }
          // Any other failure (unknown sha, no git): ancestry undeterminable — proceed.
        }
      }
      tlog(`[push-timing] head-sha + ancestry check: ${Date.now() - tAncestry}ms`);
      const tClaim = Date.now();
      // `--no-scip-guard` acts as a one-run override of `artifact_policy =
      // 'required'` at claim time; commitPoint receives `carriedScip`,
      // so the repo's policy stays `'required'` for future runs and only flips
      // `'optional' -> 'required'` when a real `--scip` artifact was supplied.
      const claim = await ledger.claim({
        repoId: regCfg.repoId, jobId: newJobId(),
        kind: 'index',
        targetSha, artifactCarried: carriedScip || Boolean(opts?.noScip),
      });
      tlog(`[push-timing] registry claim: ${Date.now() - tClaim}ms`);
      if (!claim.claimed) {
        if (claim.reason === 'writer-active') {
          throw new Error(
            `An indexing run for '${regCfg.repoId}' is already running in another process or on another machine — ` +
            `wait for it, or if it is known-dead its heartbeat will expire and the next run takes over.`
          );
        }
        throw new ScipGuardError(
          `Repo '${regCfg.repoId}' is artifact-configured (a SCIP-carrying index completed before), but this run has no ` +
          `SCIP coverage — publishing would silently downgrade the remote codebase knowledge. Re-run with --scip, ` +
          `or pass --no-scip-guard to accept the downgrade for this run.`
        );
      }
      handle = claim.handle;
      let myEpoch = handle.epoch;

      // Fence the GRAPH database at claim time (§4.1 step 3): per-repo key.
      const tFence = Date.now();
      const fenceKey = `writer_epoch:${regCfg.repoId}`;
      let fenced = await this.spannerStore.casMetadata(fenceKey, String(myEpoch), (cur) => cur === null || Number(cur) < myEpoch);
      if (!fenced) {
        // A stored fence ABOVE our fresh claim is the epoch-chain-reset
        // state (registry purged/rebuilt while the graph survived — e.g. a
        // drop-repo killed between its two halves). The ledger just granted
        // us the single active claim, so that fence is a dead writer's
        // residue: fast-forward our epoch above it (predicated registry
        // write) and fence again. A genuinely newer writer would have made
        // the claim itself fail instead.
        const cur = await this.spannerStore.getMetadata(fenceKey);
        const target = Number(cur ?? 0) + 1;
        if (Number.isFinite(target) && (await ledger.fastForwardEpoch(handle, target))) {
          myEpoch = handle.epoch;
          fenced = await this.spannerStore.casMetadata(fenceKey, String(myEpoch), (cur2) => cur2 === null || Number(cur2) < myEpoch);
          if (fenced) tlog(`[push-timing] graph fence: epoch fast-forwarded to ${myEpoch} over a stale fence`);
        }
      }
      if (!fenced) throw new Error('Stopped safely: a newer indexing run has taken over this repo — nothing from this run was applied.');
      tlog(`[push-timing] graph fence: ${Date.now() - tFence}ms`);

      await testSeam('after-claim', this.projectRoot);
      hb = new HeartbeatRunner(ledger, handle);
      hb.start();
      const fenceCheck = async (): Promise<void> => {
        hb!.assertLive();
        const cur = await this.spannerStore!.getMetadata(fenceKey);
        if (cur !== String(myEpoch)) throw new Error('Stopped: a newer indexing run has taken over this repo — its results win, and this run backed off safely.');
      };
      const guard = async (): Promise<void> => {
        await testSeam('graph-slab', this.projectRoot);
        await fenceCheck();
      };
      const registryGuard = async (): Promise<void> => {
        await testSeam('registry-request', this.projectRoot);
        await fenceCheck();
      };

      // Plan BEFORE the PUSH_GRAPH transition (§4.6 ordering): state <
      // PUSH_GRAPH proves no graph data was written, so a half-written plan
      // is safely ignorable by any successor.
      stage = 'PUSH_GRAPH';
      const tDiff = Date.now();
      const diff = await computePushDiff(raw, this.queries, this.spannerStore, opts?.unloaded);
      tlog(`[push-timing] remote inventory + diff: ${Date.now() - tDiff}ms (${diff.remoteByPath.size} remote files)`);
      const tPlan = Date.now();
      if (!(await ledger.persistPlannedFiles(handle, diff.allChanged))) throw new Error('fenced while persisting the plan');
      if (!(await ledger.transition(handle, 'PENDING', 'PUSH_GRAPH', `planned ${diff.allChanged.length}`))) {
        throw new Error('fenced before PUSH_GRAPH');
      }
      tlog(`[push-timing] plan persist + transition: ${Date.now() - tPlan}ms (${diff.allChanged.length} planned)`);
      await testSeam('after-plan', this.projectRoot);

      // Prefetch the registry receipts inventory concurrently with the
      // graph push — this job holds the claim, receipts only advance, and
      // the pull cost (~1 min at IntelliJ) otherwise sits on the critical
      // path of the PUSH_REGISTRY stage.
      const tReceipts = Date.now();
      const receiptsPromise = regStore.getRegistryFiles(regCfg.repoId).then((rows) => {
        tlog(`[push-timing] registry receipts pull: ${Date.now() - tReceipts}ms (${rows.size} rows, concurrent with graph push)`);
        return rows;
      });
      receiptsPromise.catch(() => undefined); // observed later; never unhandled

      // Reuse the diff computed for plan persistence above — recomputing it
      // inside pushGraphToSpanner doubled the full remote inventory pull
      // (the claim + fence guarantee nothing wrote in between).
      const result = await pushGraphToSpanner({
        raw, queries: this.queries, store: this.spannerStore, projectRoot: this.projectRoot,
        beforeSlab: guard, diff, storeSource: opts?.storeSource,
      });

      // Takeover healing (§4.3 rule 3): clean any partial/stale rows for the
      // predecessor's planned files and force-re-push them — graph side only;
      // registry groups are receipt-atomic and self-heal through their own wall.
      // Unloaded files are skipped: the scratch cannot rebuild them, and their
      // `files` row (written last) proves that their remote rows are complete.
      const healPaths = claim.plannedHeal.filter((p) => diff.localByPath.has(p) && !opts?.unloaded?.has(p));
      if (healPaths.length > 0) {
        await guard();
        const tHealDel = Date.now();
        await this.spannerStore.deleteFiles(healPaths);
        tlog(`[push-timing] takeover heal: ${healPaths.length} planned files cleared in ${Date.now() - tHealDel}ms`);
        const ctx = localSlabContext(raw, this.queries);
        const healNodeIds = new Set<string>();
        const tHealPush = Date.now();
        await pushFileSlabs(raw, this.spannerStore, healPaths, ctx, healNodeIds, guard);
        tlog(`[push-timing] takeover heal: ${healPaths.length} planned files re-uploaded in ${Date.now() - tHealPush}ms`);
        // Stored bodies for the healed files too (E3 / task #54) — same
        // coverage rule: a re-pushed file must carry its source when opted in.
        const { pushFileContents, restoreIncomingEdges } = await import('./db/spanner-push');
        await pushFileContents(this.spannerStore, this.projectRoot, healPaths, diff.localByPath, { storeSource: opts?.storeSource });
        // Restore cross-file incoming edges into healed nodes from every file
        // outside `healPaths`. Note: `pushGraphToSpanner` above already uploaded
        // `diff.changed` (`allChanged`), and `deleteFiles(healPaths)` just wiped
        // ALL incoming edges targeting `healNodeIds` — including edges owned by
        // unchanged files AND edges owned by files in `allChanged` that are not
        // part of `healPaths`. Skipping only `healPaths` here ensures both sets
        // of incoming edges are restored, while `healPaths`' own outgoing edges
        // were already re-uploaded by `pushFileSlabs` above.
        const healSkipSet = new Set(healPaths);
        if (healSkipSet.size < diff.localByPath.size) {
          await guard();
          const tHealEdges = Date.now();
          const restoredHealEdges = await restoreIncomingEdges(raw, this.spannerStore, healNodeIds, healSkipSet);
          tlog(`[push-timing] takeover heal: ${restoredHealEdges} fan-in edges restored in ${Date.now() - tHealEdges}ms`);
        }
      }

      await testSeam('between-pushes', this.projectRoot);
      stage = 'PUSH_REGISTRY';
      if (!(await ledger.transition(handle, 'PUSH_GRAPH', 'PUSH_REGISTRY'))) throw new Error('fenced before PUSH_REGISTRY');
      result.registry = await pushRegistry({
        raw, queries: this.queries, store: regStore,
        repoId: regCfg.repoId, graphDatabase: cfg.database,
        beforeRequest: registryGuard,
        receiptsPromise,
        unloaded: opts?.unloaded,
      });

      await testSeam('before-commit', this.projectRoot);
      const tCommit = Date.now();
      const committed = await ledger.commitPoint(handle, { targetSha, artifactCarried: carriedScip });
      tlog(`[push-timing] registry commit point: ${Date.now() - tCommit}ms`);
      if (!committed) {
        // Taken over while finishing: the successor owns the repo; our data
        // is receipted and its diffs will no-op over it (§4.6). Not an error.
      }
      hb.stop();
      return result;
    } catch (err) {
      hb?.stop();
      // Best-effort FAILED forensics (§4.6): predicate failure inside fail()
      // just means the successor already owns the ledger row — fine either way.
      if (handle) {
        const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
        await ledger.fail(handle, { stage, message: msg }).catch(() => undefined);
      }
      throw err;
    } finally {
      await regStore.close().catch(() => undefined);
    }
  }

  /** Whether this project has a Spanner backend configured (writer or attach):
   *  an env pin, or machine coordinates plus the repo's identity. Sync — no
   *  registry read; the push resolves the exact database. */
  hasSpannerBackend(): boolean {
    return resolveWriterTargetSync(this.projectRoot) !== null;
  }

  /** Whether this instance serves reads from a shared Spanner database. */
  isAttached(): boolean {
    return this.attachMode;
  }

  /**
   * The server-side graph-traversal ops (GQL, spanner-backend.md §10.1) —
   * non-null ONLY when serving remotely WITHOUT the memory mirror (mirror
   * reads are memory-speed; GQL round trips would only slow them down).
   * Explore's hot blocks branch on this to replace their sequential
   * per-node loops with anchored server-side traversals.
   */
  getRemoteGraphOps(): SpannerStore | null {
    // True when serving remotely WITHOUT the mirror. Returns the BATCHING
    // wrapper (it delegates every GQL op) so node/edge reads made by
    // GQL-driven code paths still hit the request memo instead of the wire.
    if (!this.attachMode || this.mirrorEngaged) return null;
    return this.store as unknown as SpannerStore;
  }

  // ===========================================================================
  // Database Management
  // ===========================================================================

  /**
   * Optimize the database (vacuum and analyze)
   */
  optimize(): void {
    this.db.optimize();
  }

  /**
   * Clear all data from the graph
   */
  clear(): void {
    this.runCarriedScip = false;
    this.queries.clear();
    this.dropScipCorpusMemo();
  }

  /**
   * Alias for close() for backwards compatibility.
   * @deprecated Use close() instead
   */
  destroy(): void {
    this.close();
  }

  /**
   * Completely remove SpannerCG from the project.
   * This closes the database and deletes the .spannercg directory.
   *
   * WARNING: This permanently deletes all SpannerCG data for the project.
   */
  uninitialize(): void {
    if (this.attachMode) {
      // Attached clones own nothing locally, and the SHARED database must
      // never be dropped as a side effect of a local uninit.
      this.close();
      return;
    }
    this.close();
    removeDirectory(this.projectRoot);
  }
}

export { ScipGuardError, isScipGuardError };

// Default export
export default CodeGraph;
