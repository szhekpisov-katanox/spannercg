/**
 * PostgreSQL implementation of the SpannerStore surface (pg-fork).
 *
 * `PgStore implements PublicShape<SpannerStore>`: `keyof` sees only public
 * members, so if upstream adds or changes a public SpannerStore method, the
 * fork fails to COMPILE instead of drifting silently. The upstream
 * `SpannerStore.open`/`create` hooks return `openPgStore` /
 * `createPgStore` results through the single cast in this file. Every
 * consumer typed `SpannerStore` (memory mirror, hydrate, context, portal,
 * batching store) then runs unchanged. None of them uses `instanceof` or
 * touches private members.
 *
 * Layout: one Postgres database (from the URL); each Spanner "database"
 * (`cg-<repo>`) is a SCHEMA with the same id. The pool's search_path is that
 * schema, so all SQL below is unqualified.
 *
 * Contracts kept from SpannerStore (see its comments for the why):
 *   - Edge order is (node, kind, other, line_key, col_key), byte-ordered
 *     (COLLATE "C"), matching compareEdgesCanonical.
 *   - Writes are idempotent upserts. A slab's `files` rows land after its
 *     nodes and edges; here all three share ONE transaction per slab,
 *     which is strictly stronger.
 *   - Errors surface as SpannerBackendError with mapped gRPC codes (5 = the
 *     schema or a table is absent, 6 = already exists, 14 = unreachable).
 *   - Search is served ONLY by the client-side SearchShim. There is no
 *     server-side search fallback: when the shim cannot build, the search
 *     methods throw.
 */

import {
  Node,
  Edge,
  NodeKind,
  EdgeKind,
  Language,
  FileRecord,
  SearchOptions,
  SearchResult,
  GraphStats,
  UnresolvedReference,
} from '../types';
import { SpannerBackendError } from '../errors';
import { isLowValueFile } from './queries';
import { SearchShim, ShimNodeRow } from './search-shim';
import { clampIndexedString, SpannerStore, type SpannerStoreOptions } from './spanner-store';
import {
  asPgBackendError,
  createPgPool,
  isPgRetryable,
  quoteIdent,
  withPgTransaction,
  type PgPool,
  type PgPoolClient,
  type PgQueryable,
} from './pg-client';
import { pgToConnectionProfile, toPgConnectionConfig } from './pg-profile';
import { PG_GRAPH_DDL, PG_GRAPH_SCHEMA_VERSION } from './pg-schema';

/** The public instance surface of T. `keyof` ignores private members. */
export type PublicShape<T> = { [K in keyof T]: T[K] };

// ---------------------------------------------------------------------------
// Row mapping (same shapes as SpannerStore's JSON-mode rows)
// ---------------------------------------------------------------------------

interface PgNodeRow {
  id: string;
  kind: string;
  name: string;
  qualified_name: string;
  file_path: string;
  language: string;
  start_line: number;
  end_line: number;
  start_column: number;
  end_column: number;
  docstring: string | null;
  signature: string | null;
  visibility: string | null;
  is_exported: boolean | null;
  is_async: boolean | null;
  is_static: boolean | null;
  is_abstract: boolean | null;
  decorators: string | null;
  type_parameters: string | null;
  return_type: string | null;
  file_seq: number;
  updated_at: number;
}

interface PgEdgeRow {
  source: string;
  target: string;
  kind: string;
  line: number | null;
  col: number | null;
  provenance: string | null;
  metadata: string | null;
}

interface PgFileRow {
  path: string;
  content_hash: string;
  language: string;
  size: number;
  modified_at: number;
  indexed_at: number;
  node_count: number | null;
  errors: string | null;
  scip_doc_hash: string | null;
  extractor_version: string | null;
}

type StreamStats = { rows: number; firstRowMs: number; procMs: number };

function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function rowToNode(row: PgNodeRow): Node {
  return {
    id: row.id,
    kind: row.kind as NodeKind,
    name: row.name,
    qualifiedName: row.qualified_name,
    filePath: row.file_path,
    language: row.language as Language,
    startLine: row.start_line,
    endLine: row.end_line,
    startColumn: row.start_column,
    endColumn: row.end_column,
    docstring: row.docstring ?? undefined,
    signature: row.signature ?? undefined,
    visibility: row.visibility as Node['visibility'],
    isExported: row.is_exported === true,
    isAsync: row.is_async === true,
    isStatic: row.is_static === true,
    isAbstract: row.is_abstract === true,
    decorators: row.decorators ? safeJsonParse(row.decorators, undefined) : undefined,
    typeParameters: row.type_parameters ? safeJsonParse(row.type_parameters, undefined) : undefined,
    returnType: row.return_type ?? undefined,
    updatedAt: row.updated_at,
  };
}

function rowToEdge(row: PgEdgeRow): Edge {
  return {
    source: row.source,
    target: row.target,
    kind: row.kind as EdgeKind,
    metadata: row.metadata ? safeJsonParse(row.metadata, undefined) : undefined,
    line: row.line ?? undefined,
    column: row.col ?? undefined,
    provenance: (row.provenance ?? undefined) as Edge['provenance'],
  };
}

function rowToFileRecord(row: PgFileRow): FileRecord {
  return {
    path: row.path,
    contentHash: row.content_hash,
    language: row.language as Language,
    size: row.size,
    modifiedAt: row.modified_at,
    indexedAt: row.indexed_at,
    nodeCount: row.node_count ?? 0,
    errors: row.errors ? safeJsonParse(row.errors, undefined) : undefined,
    scipDocHash: row.scip_doc_hash ?? undefined,
    extractorVersion: row.extractor_version ?? undefined,
  };
}

const NODE_COLS =
  'id, kind, name, qualified_name, file_path, language, start_line, end_line, ' +
  'start_column, end_column, docstring, signature, visibility, is_exported, ' +
  'is_async, is_static, is_abstract, decorators, type_parameters, return_type, ' +
  'file_seq, updated_at';
const NODE_COL_NAMES = NODE_COLS.split(',').map((c) => c.trim());

const EDGE_COLS = 'id AS source, target, kind, line, col, provenance, metadata';

/** Postgres text cannot hold NUL. Spanner can, but no real identifier or
 *  docstring needs it, so drop it deterministically. */
function pgText(v: string): string;
function pgText(v: string | null | undefined): string | null;
function pgText(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v.includes('\u0000') ? v.replace(/\u0000/g, '') : v;
}

/** Rows per multi-row statement inside a write transaction. */
const WRITE_BATCH = 5000;
/** Text per statement, in characters. The driver joins a batch into one
 *  array literal per column, and Node caps a string at ~512M characters. */
const WRITE_BATCH_CHARS = 8 * 1024 * 1024;

/** Tries per write transaction when Postgres aborts it as a deadlock victim
 *  or for a serialization failure. */
const WRITE_ATTEMPTS = 6;

/** Split rows into statements bounded by row count and text size. A single
 *  oversized row still gets a batch of its own. */
export function* batchRows(
  rows: unknown[][],
  maxRows = WRITE_BATCH,
  maxChars = WRITE_BATCH_CHARS
): Generator<unknown[][]> {
  let batch: unknown[][] = [];
  let chars = 0;
  for (const row of rows) {
    const size = row.reduce<number>((n, v) => n + (typeof v === 'string' ? v.length : 0), 0);
    if (batch.length > 0 && (batch.length >= maxRows || chars + size > maxChars)) {
      yield batch;
      batch = [];
      chars = 0;
    }
    batch.push(row);
    chars += size;
  }
  if (batch.length > 0) yield batch;
}

interface ColSpec {
  name: string;
  type: 'text' | 'bigint' | 'boolean';
}

/**
 * Upsert `rows` (column-ordered tuples) via one `unnest` INSERT per batch.
 * Callers dedup on the key first, because Postgres refuses to touch one row
 * twice in a single ON CONFLICT statement.
 */
async function upsertRows(
  db: PgQueryable,
  table: string,
  cols: ColSpec[],
  key: string[],
  rows: unknown[][],
  mode: 'update' | 'nothing' = 'update'
): Promise<void> {
  for (const batch of batchRows(rows)) {
    const arrays = cols.map((_, c) => batch.map((r) => r[c]));
    const unnest = cols.map((c, idx) => `$${idx + 1}::${c.type}[]`).join(', ');
    const names = cols.map((c) => c.name).join(', ');
    const nonKey = cols.filter((c) => !key.includes(c.name));
    const action =
      mode === 'nothing' || nonKey.length === 0
        ? 'DO NOTHING'
        : `DO UPDATE SET ${nonKey.map((c) => `${c.name} = EXCLUDED.${c.name}`).join(', ')}`;
    await db.query(
      `INSERT INTO ${table} (${names}) SELECT * FROM unnest(${unnest}) ON CONFLICT (${key.join(', ')}) ${action}`,
      arrays
    );
  }
}

const NODE_SPEC: ColSpec[] = [
  { name: 'id', type: 'text' }, { name: 'kind', type: 'text' }, { name: 'name', type: 'text' },
  { name: 'qualified_name', type: 'text' }, { name: 'file_path', type: 'text' }, { name: 'language', type: 'text' },
  { name: 'start_line', type: 'bigint' }, { name: 'end_line', type: 'bigint' },
  { name: 'start_column', type: 'bigint' }, { name: 'end_column', type: 'bigint' },
  { name: 'docstring', type: 'text' }, { name: 'signature', type: 'text' }, { name: 'visibility', type: 'text' },
  { name: 'is_exported', type: 'boolean' }, { name: 'is_async', type: 'boolean' },
  { name: 'is_static', type: 'boolean' }, { name: 'is_abstract', type: 'boolean' },
  { name: 'decorators', type: 'text' }, { name: 'type_parameters', type: 'text' }, { name: 'return_type', type: 'text' },
  { name: 'file_seq', type: 'bigint' }, { name: 'updated_at', type: 'bigint' },
];

const EDGE_SPEC: ColSpec[] = [
  { name: 'id', type: 'text' }, { name: 'target', type: 'text' }, { name: 'kind', type: 'text' },
  { name: 'line_key', type: 'bigint' }, { name: 'col_key', type: 'bigint' },
  { name: 'line', type: 'bigint' }, { name: 'col', type: 'bigint' },
  { name: 'provenance', type: 'text' }, { name: 'metadata', type: 'text' }, { name: 'source_file_path', type: 'text' },
];
const EDGE_KEY = ['id', 'target', 'kind', 'line_key', 'col_key'];

const REF_SPEC: ColSpec[] = [
  { name: 'ref_id', type: 'text' }, { name: 'seq', type: 'bigint' }, { name: 'from_node_id', type: 'text' },
  { name: 'reference_name', type: 'text' }, { name: 'reference_kind', type: 'text' },
  { name: 'line', type: 'bigint' }, { name: 'col', type: 'bigint' }, { name: 'candidates', type: 'text' },
  { name: 'file_path', type: 'text' }, { name: 'language', type: 'text' }, { name: 'status', type: 'text' },
  { name: 'name_tail', type: 'text' },
];

const FILE_SPEC: ColSpec[] = [
  { name: 'path', type: 'text' }, { name: 'content_hash', type: 'text' }, { name: 'language', type: 'text' },
  { name: 'size', type: 'bigint' }, { name: 'modified_at', type: 'bigint' }, { name: 'indexed_at', type: 'bigint' },
  { name: 'node_count', type: 'bigint' }, { name: 'errors', type: 'text' },
  { name: 'scip_doc_hash', type: 'text' }, { name: 'extractor_version', type: 'text' },
];

const VOCAB_SPEC: ColSpec[] = [{ name: 'segment', type: 'text' }, { name: 'name', type: 'text' }];

const META_SPEC: ColSpec[] = [
  { name: 'key', type: 'text' }, { name: 'value', type: 'text' }, { name: 'updated_at', type: 'bigint' },
];

function nodeTuple(node: Node, fileSeq: number): unknown[] {
  return [
    node.id,
    node.kind,
    pgText(clampIndexedString(node.name)),
    pgText(clampIndexedString(node.qualifiedName, 4000)),
    pgText(clampIndexedString(node.filePath)),
    node.language,
    Math.trunc(node.startLine),
    Math.trunc(node.endLine),
    Math.trunc(node.startColumn),
    Math.trunc(node.endColumn),
    pgText(node.docstring),
    pgText(node.signature),
    node.visibility ?? null,
    node.isExported === true,
    node.isAsync === true,
    node.isStatic === true,
    node.isAbstract === true,
    node.decorators ? pgText(JSON.stringify(node.decorators)) : null,
    node.typeParameters ? pgText(JSON.stringify(node.typeParameters)) : null,
    pgText(node.returnType),
    fileSeq,
    Math.trunc(node.updatedAt ?? Date.now()),
  ];
}

function edgeTuple(edge: Edge, sourceFilePath?: string): unknown[] {
  const sfp = sourceFilePath ?? edge.sourceFilePath;
  if (!sfp) {
    throw new Error(`edge ${edge.source}→${edge.target} (${edge.kind}) has no source file path`);
  }
  return [
    edge.source,
    edge.target,
    edge.kind,
    Math.trunc(edge.line ?? -1),
    Math.trunc(edge.column ?? -1),
    edge.line == null ? null : Math.trunc(edge.line),
    edge.column == null ? null : Math.trunc(edge.column),
    edge.provenance ?? null,
    edge.metadata ? pgText(JSON.stringify(edge.metadata)) : null,
    pgText(sfp),
  ];
}

function edgeIdentity(edge: Edge): string {
  return `${edge.source}|${edge.target}|${edge.kind}|${edge.line ?? -1}|${edge.column ?? -1}`;
}

/** Keep the LAST tuple per key: Spanner's last-write-wins upsert order. */
function lastByKey(rows: unknown[][], keyLen: number): unknown[][] {
  const m = new Map<string, unknown[]>();
  for (const r of rows) m.set(JSON.stringify(r.slice(0, keyLen)), r);
  return [...m.values()];
}

function compareText(a: unknown, b: unknown): number {
  return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0;
}

const SYNTH_KINDS = "('calls', 'references', 'imports', 'instantiates')";

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class PgStore implements PublicShape<SpannerStore> {
  closurePrefetchUnprofitable = false;

  private refSeq = 0;
  private projectNameTokens: Set<string> = new Set();
  private statsCache: Promise<GraphStats> | null = null;
  private dominantCache: Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> | null = null;
  private searchShimPromise: Promise<SearchShim | null> | null = null;
  private closed = false;

  private constructor(
    private readonly pool: PgPool,
    private readonly schema: string
  ) {}

  /** Open a store on an EXISTING project schema. Synchronous, as
   *  SpannerStore.open is: the pool connects on first use. */
  static open(opts: SpannerStoreOptions): PgStore {
    const profile = pgToConnectionProfile(opts as unknown as Parameters<typeof pgToConnectionProfile>[0]);
    if (!profile) throw new Error('PgStore.open requires backend "postgres"');
    quoteIdent(opts.database); // validate early
    return new PgStore(createPgPool(toPgConnectionConfig(profile.endpoint), opts.database), opts.database);
  }

  /**
   * Create the project schema and open a store on it. `CREATE SCHEMA` and
   * every table and index run in ONE transaction (Postgres DDL is
   * transactional). So a half-built schema can't exist, and "relation does
   * not exist" (code 5) really means "absent". An existing schema surfaces
   * as code 6, which `openOrCreateSpannerStore` turns into an open.
   */
  static async create(opts: SpannerStoreOptions): Promise<PgStore> {
    const store = PgStore.open(opts);
    try {
      await withPgTransaction(store.pool, async (c) => {
        await c.query(`CREATE SCHEMA ${quoteIdent(store.schema)}`);
        await c.query(`SET LOCAL search_path TO ${quoteIdent(store.schema)}`);
        for (const ddl of PG_GRAPH_DDL) await c.query(ddl);
        await c.query(
          'INSERT INTO schema_versions (version, applied_at, description) VALUES ($1, $2, $3)',
          [PG_GRAPH_SCHEMA_VERSION, Date.now(), 'spannercg postgres graph schema']
        );
      });
    } catch (err) {
      await store.close().catch(() => undefined);
      throw asPgBackendError(err);
    }
    return store;
  }

  /** Drop the project schema: the analog of dropping the Spanner database. */
  async dropDatabase(): Promise<void> {
    try {
      await this.pool.query(`DROP SCHEMA ${quoteIdent(this.schema)} CASCADE`);
    } catch (err) {
      throw asPgBackendError(err);
    }
    this.dropCaches();
  }

  /** Spanner-only (pre-splitting a table). Advisory upstream; nothing to do. */
  async addSplitPoints(_table: string, _keys: string[][]): Promise<number> {
    return 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.dropSearchShim();
    await this.pool.end();
  }

  // --- plumbing ---

  private async q<T>(sql: string, params?: unknown[]): Promise<T[]> {
    try {
      const res = await this.pool.query<T>(sql, params);
      return res.rows;
    } catch (err) {
      throw asPgBackendError(err);
    }
  }

  /** Server-side cursor read: rows reach `onBatch` in bounded batches,
   *  so peak memory is one batch (the hydrate's large pulls ride this). */
  private async streamQ<T>(
    sql: string,
    params: unknown[],
    onBatch: (rows: T[]) => void,
    batchSize = 2000
  ): Promise<StreamStats> {
    const t0 = Date.now();
    let firstRowMs = -1;
    let procMs = 0;
    let count = 0;
    try {
      await withPgTransaction(this.pool, async (c) => {
        await c.query(`DECLARE spannercg_stream NO SCROLL CURSOR FOR ${sql}`, params);
        for (;;) {
          const res = await c.query<T>(`FETCH ${Math.trunc(batchSize)} FROM spannercg_stream`);
          if (res.rows.length === 0) break;
          if (firstRowMs < 0) firstRowMs = Date.now() - t0;
          count += res.rows.length;
          const p0 = Date.now();
          onBatch(res.rows);
          procMs += Date.now() - p0;
          if (res.rows.length < batchSize) break;
        }
      });
    } catch (err) {
      throw asPgBackendError(err);
    }
    return { rows: count, firstRowMs: firstRowMs < 0 ? 0 : firstRowMs, procMs };
  }

  /** One write transaction. `fn` reruns from scratch when Postgres aborts the
   *  transaction as retryable, so it must not have side effects of its own. */
  private async write<T>(fn: (c: PgPoolClient) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withPgTransaction(this.pool, fn);
      } catch (err) {
        if (!isPgRetryable(err) || attempt >= WRITE_ATTEMPTS) throw asPgBackendError(err);
      }
      await new Promise((r) => setTimeout(r, 25 * 2 ** attempt * (0.5 + Math.random())));
    }
  }

  private dropCaches(): void {
    this.statsCache = null;
    this.dominantCache = null;
    this.dropSearchShim();
  }

  // --- search shim (the ONLY search path) ---

  startSearchShim(): void {
    if (this.searchShimPromise) return;
    if (process.env.SPANNERCG_NO_SEARCH_SHIM === '1') {
      this.searchShimPromise = Promise.resolve(null);
      return;
    }
    this.searchShimPromise = (async (): Promise<SearchShim | null> => {
      try {
        const [rows, orderRaw] = await Promise.all([
          this.q<ShimNodeRow>(`SELECT ${NODE_COLS} FROM nodes`),
          this.getMetadata('agg_file_order').catch(() => null),
        ]);
        let fileOrder: string[] | null = null;
        if (orderRaw) {
          try { fileOrder = JSON.parse(orderRaw) as string[]; } catch { fileOrder = null; }
        }
        const shim = SearchShim.build(rows, fileOrder);
        shim.setProjectNameTokens(this.projectNameTokens);
        return shim;
      } catch (e) {
        console.error(
          '[SpannerCG] Search-index build FAILED on the Postgres backend, which has NO server-side search ' +
            'fallback: search requests will fail until it builds. Reason: ' +
            (e instanceof Error ? e.message : String(e))
        );
        return null;
      }
    })();
  }

  private shimQB(): Promise<SearchShim | null> {
    this.startSearchShim();
    return this.searchShimPromise!;
  }

  /** Search-family entry: the shim, or a loud failure. */
  private async requireShim(): Promise<SearchShim> {
    const shim = await this.shimQB();
    if (shim) return shim;
    // Let a later call retry a failed build (e.g. a transient connect error).
    if (process.env.SPANNERCG_NO_SEARCH_SHIM !== '1') this.searchShimPromise = null;
    throw new SpannerBackendError(
      'Search is unavailable on the Postgres backend: its in-memory search index did not build ' +
        (process.env.SPANNERCG_NO_SEARCH_SHIM === '1'
          ? '(SPANNERCG_NO_SEARCH_SHIM=1 disables it — unset it; Postgres has no server-side search fallback).'
          : '(see the earlier "[SpannerCG] Search-index build FAILED" message).')
    );
  }

  async hasSearchShim(): Promise<boolean> {
    return (await this.shimQB()) !== null;
  }

  private dropSearchShim(): void {
    const p = this.searchShimPromise;
    this.searchShimPromise = null;
    p?.then((s) => s?.close()).catch(() => undefined);
  }

  setProjectNameTokens(tokens: Set<string>): void {
    this.projectNameTokens = tokens;
    this.searchShimPromise?.then((s) => s?.setProjectNameTokens(tokens)).catch(() => undefined);
  }

  getProjectNameTokens(): Set<string> {
    return this.projectNameTokens;
  }

  // --- streaming hydrate reads ---

  streamNodesByNames(names: string[], onBatch: (nodes: Node[]) => void): Promise<StreamStats> {
    if (names.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name = ANY($1::text[])`,
      [[...new Set(names)]],
      (rows) => onBatch(rows.map(rowToNode))
    );
  }

  streamNodesByFilePaths(paths: string[], onBatch: (nodes: Node[]) => void): Promise<StreamStats> {
    if (paths.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path = ANY($1::text[])`,
      [paths],
      (rows) => onBatch(rows.map(rowToNode))
    );
  }

  streamNodesByIds(ids: string[], onBatch: (nodes: Node[]) => void): Promise<StreamStats> {
    if (ids.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE id = ANY($1::text[])`,
      [[...new Set(ids)]],
      (rows) => onBatch(rows.map(rowToNode))
    );
  }

  streamVerifiedOverridesBySourceIds(ids: string[], onBatch: (edges: Edge[]) => void): Promise<StreamStats> {
    if (ids.length === 0) return Promise.resolve({ rows: 0, firstRowMs: 0, procMs: 0 });
    return this.streamQ<PgEdgeRow>(
      `SELECT ${EDGE_COLS} FROM edges
       WHERE id = ANY($1::text[]) AND kind = 'overrides' AND provenance = 'scip'`,
      [[...new Set(ids)]],
      (rows) => onBatch(rows.map(rowToEdge))
    );
  }

  // --- node lookups ---

  async getNodeById(id: string): Promise<Node | null> {
    const rows = await this.q<PgNodeRow>(`SELECT ${NODE_COLS} FROM nodes WHERE id = $1`, [id]);
    return rows[0] ? rowToNode(rows[0]) : null;
  }

  async getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>> {
    const out = new Map<string, Node>();
    if (ids.length === 0) return out;
    const rows = await this.q<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE id = ANY($1::text[])`,
      [[...new Set(ids)]]
    );
    const byId = new Map<string, Node>();
    for (const row of rows) byId.set(row.id, rowToNode(row));
    for (const id of ids) {
      if (out.has(id)) continue;
      const n = byId.get(id);
      if (n) out.set(id, n);
    }
    return out;
  }

  async getAllNodeIds(): Promise<string[]> {
    return (await this.q<{ id: string }>('SELECT id FROM nodes')).map((r) => r.id);
  }

  async getNodesByFile(filePath: string): Promise<Node[]> {
    const rows = await this.q<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path = $1 ORDER BY start_line`,
      [filePath]
    );
    return rows.map(rowToNode);
  }

  async getNodesByKind(kind: NodeKind): Promise<Node[]> {
    const rows = await this.q<PgNodeRow>(`SELECT ${NODE_COLS} FROM nodes WHERE kind = $1`, [kind]);
    return rows.map(rowToNode);
  }

  async getNodesByName(name: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByName(name);
    const rows = await this.q<PgNodeRow>(`SELECT ${NODE_COLS} FROM nodes WHERE name = $1`, [name]);
    return rows.map(rowToNode);
  }

  async getNodesByNames(names: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(names.map((n) => [n, shim.qb.getNodesByName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of names) out.set(n, []);
    if (names.length === 0) return out;
    const rows = await this.q<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name = ANY($1::text[])`,
      [[...new Set(names)]]
    );
    for (const row of rows) out.get(row.name)?.push(rowToNode(row));
    return out;
  }

  async getNodesByLowerNames(lowerNames: string[]): Promise<Map<string, Node[]>> {
    const shim = await this.shimQB();
    if (shim) return new Map(lowerNames.map((n) => [n, shim.qb.getNodesByLowerName(n)]));
    const out = new Map<string, Node[]>();
    for (const n of lowerNames) out.set(n, []);
    if (lowerNames.length === 0) return out;
    const rows = await this.q<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE name_lower = ANY($1::text[])`,
      [[...new Set(lowerNames)]]
    );
    for (const row of rows) out.get(row.name.toLowerCase())?.push(rowToNode(row));
    return out;
  }

  async getNodesByNamePrefix(prefix: string, limit = 20): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByNamePrefix(prefix, limit);
    const rows = await this.q<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE starts_with(name, $1) ORDER BY name LIMIT $2`,
      [prefix, Math.trunc(limit)]
    );
    return rows.map(rowToNode);
  }

  async getNodesByLowerName(lowerName: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByLowerName(lowerName);
    const rows = await this.q<PgNodeRow>(`SELECT ${NODE_COLS} FROM nodes WHERE name_lower = $1`, [lowerName]);
    return rows.map(rowToNode);
  }

  async getNodesByQualifiedNameExact(qualifiedName: string): Promise<Node[]> {
    const shim = await this.shimQB();
    if (shim) return shim.qb.getNodesByQualifiedNameExact(qualifiedName);
    const rows = await this.q<PgNodeRow>(`SELECT ${NODE_COLS} FROM nodes WHERE qualified_name = $1`, [qualifiedName]);
    return rows.map(rowToNode);
  }

  // --- edge lookups ---

  async getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Promise<Edge[]> {
    const params: unknown[] = [sourceId];
    let sql = `SELECT ${EDGE_COLS} FROM edges WHERE id = $1`;
    if (kinds && kinds.length > 0) {
      params.push(kinds);
      sql += ` AND kind = ANY($${params.length}::text[])`;
    }
    if (provenance) {
      params.push(provenance);
      sql += ` AND provenance = $${params.length}`;
    }
    sql += ' ORDER BY kind, target, line_key, col_key';
    return (await this.q<PgEdgeRow>(sql, params)).map(rowToEdge);
  }

  async getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    const params: unknown[] = [targetId];
    let sql = `SELECT ${EDGE_COLS} FROM edges WHERE target = $1`;
    if (kinds && kinds.length > 0) {
      params.push(kinds);
      sql += ` AND kind = ANY($2::text[])`;
    }
    sql += ' ORDER BY kind, id, line_key, col_key';
    return (await this.q<PgEdgeRow>(sql, params)).map(rowToEdge);
  }

  async getEdgesForNodes(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    const params: unknown[] = [[...nodeIds]];
    let kindFilter = '';
    if (kinds && kinds.length > 0) {
      params.push(kinds);
      kindFilter = ' AND kind = ANY($2::text[])';
    }
    const out: Edge[] = [];
    if (direction === 'outgoing' || direction === 'both') {
      const rows = await this.q<PgEdgeRow>(
        `SELECT ${EDGE_COLS} FROM edges WHERE id = ANY($1::text[])${kindFilter} ` +
          'ORDER BY id, kind, target, line_key, col_key',
        params
      );
      for (const row of rows) out.push(rowToEdge(row));
    }
    if (direction === 'incoming' || direction === 'both') {
      const rows = await this.q<PgEdgeRow>(
        `SELECT ${EDGE_COLS} FROM edges WHERE target = ANY($1::text[])${kindFilter} ` +
          'ORDER BY target, kind, id, line_key, col_key',
        params
      );
      for (const row of rows) out.push(rowToEdge(row));
    }
    return out;
  }

  async getEdgesAndNeighbors(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<{ edges: Edge[]; nodes: Map<string, Node> }> {
    const edges: Edge[] = [];
    const nodes = new Map<string, Node>();
    if (nodeIds.length === 0) return { edges, nodes };
    const params: unknown[] = [[...nodeIds]];
    let kindFilter = '';
    if (kinds && kinds.length > 0) {
      params.push(kinds);
      kindFilter = ' AND e.kind = ANY($2::text[])';
    }
    const nodeCols = NODE_COL_NAMES.map((c) => `n.${c} AS n_${c}`).join(', ');
    const edgeCols = 'e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata';
    const stripPrefix = (row: Record<string, unknown>): PgNodeRow => {
      const out: Record<string, unknown> = {};
      for (const c of NODE_COL_NAMES) out[c] = row[`n_${c}`];
      return out as unknown as PgNodeRow;
    };
    const leg = (dir: 'outgoing' | 'incoming') => {
      const [anchor, join, order] =
        dir === 'outgoing'
          ? ['e.id', 'e.target', 'e.id, e.kind, e.target, e.line_key, e.col_key']
          : ['e.target', 'e.id', 'e.target, e.kind, e.id, e.line_key, e.col_key'];
      // LEFT JOIN: a dangling endpoint keeps its edge (same as SpannerStore).
      return this.q<Record<string, unknown>>(
        `SELECT ${edgeCols}, ${nodeCols} FROM edges e LEFT JOIN nodes n ON n.id = ${join} ` +
          `WHERE ${anchor} = ANY($1::text[])${kindFilter} ORDER BY ${order}`,
        params
      );
    };
    const legs =
      direction === 'both' ? await Promise.all([leg('outgoing'), leg('incoming')]) : [await leg(direction)];
    for (const rows of legs) {
      for (const row of rows) {
        edges.push(rowToEdge(row as unknown as PgEdgeRow));
        if (row.n_id == null) continue;
        const n = rowToNode(stripPrefix(row));
        if (!nodes.has(n.id)) nodes.set(n.id, n);
      }
    }
    return { edges, nodes };
  }

  async findEdgesBetweenNodes(nodeIds: string[], kinds?: EdgeKind[]): Promise<Edge[]> {
    if (nodeIds.length === 0) return [];
    const params: unknown[] = [nodeIds];
    let sql = `SELECT ${EDGE_COLS} FROM edges WHERE id = ANY($1::text[]) AND target = ANY($1::text[])`;
    if (kinds && kinds.length > 0) {
      params.push(kinds);
      sql += ' AND kind = ANY($2::text[])';
    }
    sql += ' ORDER BY id, kind, target, line_key, col_key';
    return (await this.q<PgEdgeRow>(sql, params)).map(rowToEdge);
  }

  // --- search: SearchShim only ---

  async searchNodes(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    return (await this.requireShim()).qb.searchNodes(query, options);
  }

  async searchNodesMulti(queries: string[], options: SearchOptions = {}): Promise<Map<string, SearchResult[]>> {
    const shim = await this.requireShim();
    return new Map(queries.map((qy) => [qy, shim.qb.searchNodes(qy, options)]));
  }

  async findNodesByExactName(names: string[], options: SearchOptions = {}): Promise<SearchResult[]> {
    return (await this.requireShim()).qb.findNodesByExactName(names, options);
  }

  async findNodesByNameSubstringMulti(
    substrings: string[],
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<Map<string, SearchResult[]>> {
    const shim = await this.requireShim();
    return new Map(substrings.map((sub) => [sub, shim.qb.findNodesByNameSubstring(sub, options)]));
  }

  async findNodesByNameSubstring(
    substring: string,
    options: SearchOptions & { excludePrefix?: boolean } = {}
  ): Promise<SearchResult[]> {
    return (await this.requireShim()).qb.findNodesByNameSubstring(substring, options);
  }

  // --- files ---

  async getFileByPath(filePath: string): Promise<FileRecord | null> {
    const rows = await this.q<PgFileRow>('SELECT * FROM files WHERE path = $1', [filePath]);
    return rows[0] ? rowToFileRecord(rows[0]) : null;
  }

  async getFilesByPaths(paths: readonly string[]): Promise<Map<string, FileRecord>> {
    const out = new Map<string, FileRecord>();
    if (paths.length === 0) return out;
    const rows = await this.q<PgFileRow>('SELECT * FROM files WHERE path = ANY($1::text[])', [[...new Set(paths)]]);
    for (const r of rows) {
      const rec = rowToFileRecord(r);
      out.set(rec.path, rec);
    }
    return out;
  }

  async getFileContents(paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (paths.length === 0) return out;
    const rows = await this.q<{ path: string; content: string | null }>(
      `SELECT fc.path AS path, fc.content AS content
         FROM file_contents fc JOIN files f ON f.path = fc.path
        WHERE fc.path = ANY($1::text[]) AND fc.content_hash = f.content_hash`,
      [[...new Set(paths)]]
    );
    for (const r of rows) if (typeof r.content === 'string') out.set(r.path, r.content);
    return out;
  }

  async putFileContents(entries: Array<{ path: string; content: string; contentHash: string }>): Promise<void> {
    if (entries.length === 0) return;
    const rows = lastByKey(entries.map((e) => [e.path, pgText(e.content), e.contentHash]), 1);
    await this.write((c) =>
      upsertRows(c, 'file_contents', [
        { name: 'path', type: 'text' }, { name: 'content', type: 'text' }, { name: 'content_hash', type: 'text' },
      ], ['path'], rows)
    );
  }

  async scipCoverageExists(): Promise<boolean> {
    const rows = await this.q<{ one: number }>(
      "SELECT 1 AS one FROM files WHERE scip_doc_hash IS NOT NULL AND scip_doc_hash != '' LIMIT 1"
    );
    return rows.length > 0;
  }

  async hasAnyGraphRows(): Promise<boolean> {
    if ((await this.q('SELECT 1 AS one FROM nodes LIMIT 1')).length > 0) return true;
    return (await this.q('SELECT 1 AS one FROM unresolved_refs LIMIT 1')).length > 0;
  }

  async filterPathsWithRemoteNodes(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const found: string[] = [];
    for (let i = 0; i < filePaths.length; i += 1000) {
      const rows = await this.q<{ file_path: string }>(
        'SELECT DISTINCT file_path FROM nodes WHERE file_path = ANY($1::text[])',
        [filePaths.slice(i, i + 1000)]
      );
      for (const r of rows) found.push(r.file_path);
    }
    return found;
  }

  async getAllFiles(): Promise<FileRecord[]> {
    return (await this.q<PgFileRow>('SELECT * FROM files ORDER BY path')).map(rowToFileRecord);
  }

  async getIncomingEdgesForFiles(
    paths: string[]
  ): Promise<Array<Edge & { targetName: string; targetKind: string; sourceFilePath: string }>> {
    if (paths.length === 0) return [];
    const rows = await this.q<PgEdgeRow & { target_name: string; target_kind: string; source_file_path: string }>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata,
              tgt.name AS target_name, tgt.kind AS target_kind, e.source_file_path
       FROM edges e
       JOIN nodes tgt ON tgt.id = e.target
       WHERE tgt.file_path = ANY($1::text[])
         AND e.kind != 'contains'
       ORDER BY e.id, e.target, e.kind`,
      [paths]
    );
    return rows.map((r) => ({
      ...rowToEdge(r),
      targetName: r.target_name,
      targetKind: r.target_kind,
      sourceFilePath: r.source_file_path,
    }));
  }

  async getNodesByFilePaths(paths: string[]): Promise<Node[]> {
    if (paths.length === 0) return [];
    const rows = await this.q<PgNodeRow>(
      `SELECT ${NODE_COLS} FROM nodes WHERE file_path = ANY($1::text[]) ORDER BY id`,
      [paths]
    );
    return rows.map(rowToNode);
  }

  async getEdgesBySourceFiles(paths: string[]): Promise<Edge[]> {
    if (paths.length === 0) return [];
    const rows = await this.q<PgEdgeRow>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata
       FROM edges e JOIN nodes s ON s.id = e.id
       WHERE s.file_path = ANY($1::text[])
       ORDER BY e.id, e.target, e.kind`,
      [paths]
    );
    return rows.map(rowToEdge);
  }

  async getImplementsEdgesByTargetNames(baseNames: string[]): Promise<Edge[]> {
    if (baseNames.length === 0) return [];
    const rows = await this.q<PgEdgeRow>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata
       FROM edges e JOIN nodes t ON t.id = e.target
       WHERE e.kind IN ('implements', 'extends') AND t.name = ANY($1::text[])
       ORDER BY e.id, e.target`,
      [baseNames]
    );
    return rows.map(rowToEdge);
  }

  async getMethodsOfClasses(classIds: string[]): Promise<{ edges: Edge[]; methods: Node[] }> {
    if (classIds.length === 0) return { edges: [], methods: [] };
    const nodeColsN = NODE_COL_NAMES.map((c) => `n.${c}`).join(', ');
    const rows = await this.q<PgNodeRow & { source: string; target: string }>(
      `SELECT e.id AS source, e.target, ${nodeColsN}
       FROM edges e JOIN nodes n ON n.id = e.target
       WHERE e.kind = 'contains' AND e.id = ANY($1::text[]) AND n.kind = 'method'
       ORDER BY e.id, e.target`,
      [classIds]
    );
    const edges: Edge[] = [];
    const methods: Node[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      edges.push({ source: r.source, target: r.target, kind: 'contains' });
      if (!seen.has(r.id)) {
        seen.add(r.id);
        methods.push(rowToNode(r));
      }
    }
    return { edges, methods };
  }

  async getFailedRefsByTails(tails: string[]): Promise<Array<Record<string, unknown>>> {
    if (tails.length === 0) return [];
    return this.q<Record<string, unknown>>(
      `SELECT seq, from_node_id, reference_name, reference_kind, line, col, candidates,
              file_path, language, status, name_tail
       FROM unresolved_refs WHERE status = 'failed' AND name_tail = ANY($1::text[])
       ORDER BY seq`,
      [tails]
    );
  }

  async getVerifiedOverridesBySourceIds(ids: string[]): Promise<Edge[]> {
    if (ids.length === 0) return [];
    const rows = await this.q<PgEdgeRow>(
      `SELECT ${EDGE_COLS} FROM edges
       WHERE id = ANY($1::text[]) AND kind = 'overrides' AND provenance = 'scip'
       ORDER BY target, id`,
      [[...new Set(ids)]]
    );
    return rows.map(rowToEdge);
  }

  async dumpGraphForVerification(): Promise<{ nodes: string[]; edges: string[] }> {
    const nodeRows = await this.q<{ kind: string; name: string; file_path: string; start_line: number; end_line: number }>(
      'SELECT kind, name, file_path, start_line, end_line FROM nodes ORDER BY file_path, start_line, kind, name'
    );
    const edgeRows = await this.q<{ src: string; tgt: string; kind: string; line: number | null; prov: string }>(
      `SELECT s.file_path || ':' || s.name AS src, t.file_path || ':' || t.name AS tgt,
              e.kind AS kind, e.line AS line, COALESCE(e.provenance, '') AS prov
       FROM edges e JOIN nodes s ON s.id = e.id JOIN nodes t ON t.id = e.target
       ORDER BY src, tgt, kind, line`
    );
    return { nodes: nodeRows.map((r) => JSON.stringify(r)), edges: edgeRows.map((r) => JSON.stringify(r)) };
  }

  async getAllFilePaths(): Promise<string[]> {
    return (await this.q<{ path: string }>('SELECT path FROM files ORDER BY path')).map((r) => r.path);
  }

  async getDependentFilePaths(filePath: string): Promise<string[]> {
    const rows = await this.q<{ fp: string }>(
      `SELECT DISTINCT src.file_path AS fp
       FROM edges e
       JOIN nodes tgt ON tgt.id = e.target
       JOIN nodes src ON src.id = e.id
       WHERE tgt.file_path = $1 AND e.kind != 'contains' AND src.file_path != $1`,
      [filePath]
    );
    return rows.map((r) => r.fp);
  }

  async getDependencyFilePaths(filePath: string): Promise<string[]> {
    const rows = await this.q<{ fp: string }>(
      `SELECT DISTINCT tgt.file_path AS fp
       FROM edges e
       JOIN nodes src ON src.id = e.id
       JOIN nodes tgt ON tgt.id = e.target
       WHERE src.file_path = $1 AND e.kind != 'contains' AND tgt.file_path != $1`,
      [filePath]
    );
    return rows.map((r) => r.fp);
  }

  async getNodeNamesByFiles(filePaths: string[]): Promise<string[]> {
    if (filePaths.length === 0) return [];
    const rows = await this.q<{ name: string }>(
      'SELECT DISTINCT name FROM nodes WHERE file_path = ANY($1::text[])',
      [filePaths]
    );
    return rows.map((r) => r.name);
  }

  async getFilesContainingLowerNames(lowerNames: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (lowerNames.length === 0) return out;
    const rows = await this.q<{ file_path: string; name_lower: string }>(
      'SELECT DISTINCT file_path, name_lower FROM nodes WHERE name_lower = ANY($1::text[])',
      [[...new Set(lowerNames)]]
    );
    for (const r of rows) {
      let set = out.get(r.file_path);
      if (!set) out.set(r.file_path, (set = new Set()));
      set.add(r.name_lower);
    }
    return out;
  }

  async getNodeNamesGroupedByFile(filePaths: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    for (const p of filePaths) out.set(p, new Set());
    if (filePaths.length === 0) return out;
    const rows = await this.q<{ file_path: string; name: string }>(
      'SELECT DISTINCT file_path, name FROM nodes WHERE file_path = ANY($1::text[])',
      [[...new Set(filePaths)]]
    );
    for (const r of rows) out.get(r.file_path)?.add(r.name);
    return out;
  }

  // --- stats / status / analytics ---

  async getStats(): Promise<GraphStats> {
    if (this.statsCache) return this.statsCache;
    const p = this.readAggregate<GraphStats>('agg_graph_stats').then((hit) =>
      hit !== undefined ? hit : this.computeStats()
    );
    this.statsCache = p;
    p.catch(() => {
      if (this.statsCache === p) this.statsCache = null;
    });
    return p;
  }

  private async readAggregate<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.getMetadata(key);
      if (raw === null) return undefined;
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private async computeStats(): Promise<GraphStats> {
    const [counts, nodeKindRows, edgeKindRows, langRows] = await Promise.all([
      this.q<{ node_count: number; edge_count: number; file_count: number }>(
        `SELECT (SELECT COUNT(*) FROM nodes) AS node_count,
                (SELECT COUNT(*) FROM edges) AS edge_count,
                (SELECT COUNT(*) FROM files) AS file_count`
      ).then((r) => r[0]),
      this.q<{ kind: string; count: number }>('SELECT kind, COUNT(*) AS count FROM nodes GROUP BY kind'),
      this.q<{ kind: string; count: number }>('SELECT kind, COUNT(*) AS count FROM edges GROUP BY kind'),
      this.q<{ language: string; count: number }>('SELECT language, COUNT(*) AS count FROM files GROUP BY language'),
    ]);
    const nodesByKind = {} as Record<NodeKind, number>;
    for (const row of nodeKindRows) nodesByKind[row.kind as NodeKind] = row.count;
    const edgesByKind = {} as Record<EdgeKind, number>;
    for (const row of edgeKindRows) edgesByKind[row.kind as EdgeKind] = row.count;
    const filesByLanguage = {} as Record<Language, number>;
    for (const row of langRows) filesByLanguage[row.language as Language] = row.count;
    return {
      nodeCount: counts?.node_count ?? 0,
      edgeCount: counts?.edge_count ?? 0,
      fileCount: counts?.file_count ?? 0,
      nodesByKind,
      edgesByKind,
      filesByLanguage,
      dbSizeBytes: 0,
      walSizeBytes: 0,
      lastUpdated: Date.now(),
    };
  }

  async getNodeAndEdgeCount(): Promise<{ nodes: number; edges: number }> {
    const [row] = await this.q<{ nodes: number; edges: number }>(
      'SELECT (SELECT COUNT(*) FROM nodes) AS nodes, (SELECT COUNT(*) FROM edges) AS edges'
    );
    return { nodes: row?.nodes ?? 0, edges: row?.edges ?? 0 };
  }

  async getUnresolvedReferencesCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>('SELECT COUNT(*) AS n FROM unresolved_refs');
    return row?.n ?? 0;
  }

  async getTopUnresolvedRefNames(limit = 10): Promise<Array<{ name: string; count: number }>> {
    const rows = await this.q<{ name: string; n: number }>(
      `SELECT reference_name AS name, COUNT(*) AS n FROM unresolved_refs
       GROUP BY reference_name ORDER BY n DESC, name ASC LIMIT $1`,
      [Math.trunc(limit)]
    );
    return rows.map((r) => ({ name: r.name, count: r.n }));
  }

  async getUnresolvedDistinctCount(): Promise<number> {
    const [row] = await this.q<{ n: number }>('SELECT COUNT(DISTINCT reference_name) AS n FROM unresolved_refs');
    return row?.n ?? 0;
  }

  async getEdgeProvenanceCounts(kinds?: EdgeKind[]): Promise<Array<{ provenance: string; count: number }>> {
    const where = kinds && kinds.length > 0 ? 'WHERE kind = ANY($1::text[])' : '';
    return this.q<{ provenance: string; count: number }>(
      `SELECT COALESCE(provenance, 'tree-sitter') AS provenance, COUNT(*) AS count
       FROM edges ${where} GROUP BY COALESCE(provenance, 'tree-sitter') ORDER BY count DESC`,
      where ? [kinds] : undefined
    );
  }

  async getTopCallTargets(limit = 20): Promise<Array<{ id: string; count: number }>> {
    return this.q<{ id: string; count: number }>(
      `SELECT target AS id, COUNT(*) AS count FROM edges WHERE kind = 'calls'
       GROUP BY target ORDER BY count DESC LIMIT $1`,
      [Math.trunc(limit)]
    );
  }

  async getLastIndexedAt(): Promise<number | null> {
    const [row] = await this.q<{ t: number | null }>('SELECT MAX(indexed_at) AS t FROM files');
    return row?.t ?? null;
  }

  async getDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    if (this.dominantCache) return this.dominantCache;
    const p = this.readAggregate<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null>(
      'agg_dominant_file'
    ).then((hit) => (hit !== undefined ? hit : this.computeDominantFile()));
    this.dominantCache = p;
    p.catch(() => {
      if (this.dominantCache === p) this.dominantCache = null;
    });
    return p;
  }

  private async computeDominantFile(): Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null> {
    const rows = await this.q<{ file_path: string; edge_count: number }>(
      `SELECT n.file_path AS file_path, COUNT(*) AS edge_count
       FROM edges e
       JOIN nodes n ON e.id = n.id
       JOIN nodes m ON e.target = m.id
       WHERE n.file_path = m.file_path
       GROUP BY n.file_path
       ORDER BY edge_count DESC
       LIMIT 20`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.file_path));
    if (filtered.length === 0 || filtered[0]!.edge_count < 20) return null;
    return {
      filePath: filtered[0]!.file_path,
      edgeCount: filtered[0]!.edge_count,
      nextEdgeCount: filtered[1]?.edge_count ?? 0,
    };
  }

  async getTopRouteFile(): Promise<{ filePath: string; routeCount: number; totalRoutes: number } | null> {
    const rows = await this.q<{ file_path: string; cnt: number }>(
      `SELECT file_path, COUNT(*) AS cnt FROM nodes WHERE kind = 'route'
       GROUP BY file_path ORDER BY cnt DESC LIMIT 20`
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.file_path));
    if (filtered.length === 0) return null;
    const totalRoutes = filtered.reduce((sum, r) => sum + r.cnt, 0);
    const top = filtered[0]!;
    if (totalRoutes < 3 || top.cnt < 3) return null;
    if (top.cnt / totalRoutes < 0.3) return null;
    return { filePath: top.file_path, routeCount: top.cnt, totalRoutes };
  }

  async getRoutingManifest(limit = 40): Promise<{
    entries: Array<{ url: string; handler: string; handlerFile: string; handlerLine: number; handlerKind: string }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null> {
    const rows = await this.q<{ url: string; handler: string; handler_file: string; handler_line: number; handler_kind: string }>(
      `SELECT r.name AS url, h.name AS handler, h.file_path AS handler_file,
              h.start_line AS handler_line, h.kind AS handler_kind
       FROM nodes r
       JOIN edges e ON e.id = r.id
       JOIN nodes h ON e.target = h.id
       WHERE r.kind = 'route'
         AND e.kind IN ('references', 'calls')
         AND h.kind IN ('function', 'method', 'class')
       ORDER BY r.file_path, r.start_line
       LIMIT $1`,
      [Math.trunc(limit)]
    );
    const filtered = rows.filter((r) => !isLowValueFile(r.handler_file));
    if (filtered.length < 3) return null;
    const fileCounts = new Map<string, number>();
    for (const r of filtered) fileCounts.set(r.handler_file, (fileCounts.get(r.handler_file) ?? 0) + 1);
    let topHandlerFile: string | null = null;
    let topHandlerFileCount = 0;
    for (const [file, count] of fileCounts) {
      if (count > topHandlerFileCount) {
        topHandlerFile = file;
        topHandlerFileCount = count;
      }
    }
    return {
      entries: filtered.map((r) => ({
        url: r.url,
        handler: r.handler,
        handlerFile: r.handler_file,
        handlerLine: r.handler_line,
        handlerKind: r.handler_kind,
      })),
      topHandlerFile,
      topHandlerFileCount,
      totalRoutes: filtered.length,
    };
  }

  // --- metadata / segment vocab ---

  async getMetadata(key: string): Promise<string | null> {
    const rows = await this.q<{ value: string }>('SELECT value FROM project_metadata WHERE key = $1', [key]);
    return rows[0]?.value ?? null;
  }

  async setMetadata(key: string, value: string): Promise<void> {
    await this.q(
      `INSERT INTO project_metadata (key, value, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [key, pgText(value), Date.now()]
    );
  }

  /** Serialize every reader/writer of one metadata key for the rest of the
   *  transaction. Spanner's read lock covers an ABSENT row too. `FOR UPDATE`
   *  alone does not, so an advisory lock on (schema, key) does that job. */
  private async lockMetadataKey(c: PgPoolClient, key: string): Promise<string | null> {
    // Schema ids never contain '/', so it separates unambiguously (text cannot carry NUL).
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${this.schema}/${pgText(key)}`]);
    const res = await c.query<{ value: string }>('SELECT value FROM project_metadata WHERE key = $1 FOR UPDATE', [key]);
    return res.rows[0]?.value ?? null;
  }

  async casMetadata(key: string, next: string, allow: (current: string | null) => boolean): Promise<boolean> {
    return this.write(async (c) => {
      const current = await this.lockMetadataKey(c, key);
      if (!allow(current)) return false;
      await upsertRows(c, 'project_metadata', META_SPEC, ['key'], [[key, pgText(next), Date.now()]]);
      return true;
    });
  }

  async stampMetadataAtomic(
    entries: Record<string, string>,
    guard?: { key: string; expect: (current: string | null) => boolean }
  ): Promise<boolean> {
    return this.write(async (c) => {
      if (guard) {
        const current = await this.lockMetadataKey(c, guard.key);
        if (!guard.expect(current)) return false;
      }
      const now = Date.now();
      const rows = lastByKey(Object.entries(entries).map(([k, v]) => [k, pgText(v), now]), 1);
      await upsertRows(c, 'project_metadata', META_SPEC, ['key'], rows);
      return true;
    });
  }

  async getSegmentNameCounts(segments: string[]): Promise<Map<string, number>> {
    if (segments.length === 0) return new Map();
    const rows = await this.q<{ segment: string; n: number }>(
      `SELECT segment, COUNT(*) AS n FROM name_segment_vocab
       WHERE segment = ANY($1::text[]) GROUP BY segment`,
      [segments]
    );
    return new Map(rows.map((r) => [r.segment, r.n]));
  }

  async getSegmentCoOccurrence(
    variants: Array<{ segment: string; word: string }>,
    minWords: number,
    limit: number
  ): Promise<Array<{ name: string; matches: number }>> {
    if (variants.length === 0) return [];
    return this.q<{ name: string; matches: number }>(
      `SELECT v.name, COUNT(DISTINCT m.word) AS matches
       FROM name_segment_vocab v
       JOIN unnest($1::text[], $2::text[]) AS m(segment, word) ON v.segment = m.segment
       GROUP BY v.name
       HAVING COUNT(DISTINCT m.word) >= $3
       ORDER BY matches DESC, length(v.name) ASC, v.name ASC
       LIMIT $4`,
      [variants.map((v) => v.segment), variants.map((v) => v.word), Math.trunc(minWords), Math.trunc(limit)]
    );
  }

  async getNamesForSegment(segment: string, limit: number): Promise<string[]> {
    const rows = await this.q<{ name: string }>(
      'SELECT name FROM name_segment_vocab WHERE segment = $1 ORDER BY length(name) ASC, name ASC LIMIT $2',
      [segment, Math.trunc(limit)]
    );
    return rows.map((r) => r.name);
  }

  async getDistinctNodeNames(limit: number, offset: number): Promise<string[]> {
    const rows = await this.q<{ name: string }>(
      `SELECT DISTINCT name FROM nodes WHERE kind NOT IN ('file', 'import')
       ORDER BY name LIMIT $1 OFFSET $2`,
      [Math.trunc(limit), Math.trunc(offset)]
    );
    return rows.map((r) => r.name);
  }

  // ===========================================================================
  // Write path
  // ===========================================================================

  private refTuple(ref: UnresolvedReference, dupOrdinal: number): unknown[] {
    return [
      SpannerStore.deterministicRefId(ref, dupOrdinal),
      this.refSeq++,
      ref.fromNodeId,
      pgText(clampIndexedString(ref.referenceName)),
      ref.referenceKind,
      Math.trunc(ref.line),
      Math.trunc(ref.column),
      ref.candidates ? pgText(JSON.stringify(ref.candidates)) : null,
      pgText(clampIndexedString(ref.filePath ?? '')),
      ref.language ?? 'unknown',
      (ref as { status?: string }).status ?? 'pending',
      pgText(clampIndexedString((ref as { nameTail?: string }).nameTail ?? '')),
    ];
  }

  /**
   * Store a slab of file bundles in ONE transaction: nodes + refs + vocab,
   * then edges (each edge's source node exists by then), then the `files`
   * markers. The order matches SpannerStore's three stages, and the single
   * commit makes the "markers last" crash rule hold trivially.
   */
  async storeFileBundles(
    bundles: Array<{ nodes: Node[]; edges: Edge[]; refs: UnresolvedReference[]; file: FileRecord }>
  ): Promise<void> {
    if (bundles.length === 0) return;
    this.dropCaches();

    const nodeRows: unknown[][] = [];
    const vocabRows: unknown[][] = [];
    const vocabSeen = new Set<string>();
    const refRows: unknown[][] = [];
    const refTupleCounts = new Map<string, number>();
    for (const bundle of bundles) {
      bundle.nodes.forEach((node, i) => {
        nodeRows.push(nodeTuple(node, i));
        for (const row of SpannerStore.vocabRowsForNode(node)) {
          const k = `${row.segment}|${row.name}`;
          if (vocabSeen.has(k)) continue;
          vocabSeen.add(k);
          vocabRows.push([pgText(row.segment), pgText(row.name)]);
        }
      });
      for (const ref of bundle.refs) {
        const sig =
          `${ref.filePath ?? ''}\0${ref.fromNodeId}\0${ref.referenceName}\0` +
          `${ref.referenceKind}\0${Math.trunc(ref.line)}\0${Math.trunc(ref.column)}`;
        const dupOrdinal = refTupleCounts.get(sig) ?? 0;
        refTupleCounts.set(sig, dupOrdinal + 1);
        refRows.push(this.refTuple(ref, dupOrdinal));
      }
    }
    // Push workers share vocab rows. One global lock order prevents deadlocks.
    vocabRows.sort((a, b) => compareText(a[0], b[0]) || compareText(a[1], b[1]));
    const edgeRows: unknown[][] = [];
    const seenEdge = new Set<string>();
    for (const bundle of bundles) {
      for (const edge of bundle.edges) {
        const k = edgeIdentity(edge);
        if (seenEdge.has(k)) continue;
        seenEdge.add(k);
        edgeRows.push(edgeTuple(edge, bundle.file.path));
      }
    }
    const fileRows = lastByKey(
      bundles.map((b) => [
        b.file.path,
        b.file.contentHash,
        b.file.language,
        Math.trunc(b.file.size),
        Math.trunc(b.file.modifiedAt),
        Math.trunc(b.file.indexedAt),
        Math.trunc(b.file.nodeCount ?? b.nodes.length),
        b.file.errors ? pgText(JSON.stringify(b.file.errors)) : null,
        b.file.scipDocHash ?? null,
        b.file.extractorVersion ?? null,
      ]),
      1
    );

    await this.write(async (c) => {
      await upsertRows(c, 'nodes', NODE_SPEC, ['id'], lastByKey(nodeRows, 1));
      await upsertRows(c, 'name_segment_vocab', VOCAB_SPEC, ['segment', 'name'], vocabRows, 'nothing');
      await upsertRows(c, 'unresolved_refs', REF_SPEC, ['ref_id'], lastByKey(refRows, 1));
      await upsertRows(c, 'edges', EDGE_SPEC, EDGE_KEY, edgeRows);
      await upsertRows(c, 'files', FILE_SPEC, ['path'], fileRows);
    });
  }

  /**
   * Remove files and every row hanging off them. Each 500-path chunk is one
   * transaction: incoming edges into the doomed nodes, then the nodes
   * (their outgoing edges cascade), the refs, and last the `files` markers.
   */
  async deleteFiles(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return;
    this.dropCaches();
    const CHUNK = 500;
    const progressStep = filePaths.length >= 5000 ? Math.max(1, Math.floor(filePaths.length / 10)) : 0;
    let nextProgress = progressStep;
    for (let i = 0; i < filePaths.length; i += CHUNK) {
      const paths = filePaths.slice(i, i + CHUNK);
      await this.write(async (c) => {
        await c.query(
          'DELETE FROM edges WHERE target IN (SELECT id FROM nodes WHERE file_path = ANY($1::text[]))',
          [paths]
        );
        await c.query('DELETE FROM nodes WHERE file_path = ANY($1::text[])', [paths]);
        await c.query('DELETE FROM unresolved_refs WHERE file_path = ANY($1::text[])', [paths]);
        await c.query('DELETE FROM files WHERE path = ANY($1::text[])', [paths]);
      });
      const done = Math.min(filePaths.length, i + CHUNK);
      if (progressStep && done >= nextProgress && done < filePaths.length) {
        console.log(`Postgres push: ${done}/${filePaths.length} stale files deleted`);
        while (nextProgress <= done) nextProgress += progressStep;
      }
    }
  }

  async insertEdges(edges: Edge[]): Promise<number> {
    if (edges.length === 0) return 0;
    const rows: unknown[][] = [];
    const seen = new Set<string>();
    for (const edge of edges) {
      const k = edgeIdentity(edge);
      if (seen.has(k)) continue;
      seen.add(k);
      rows.push(edgeTuple(edge));
    }
    this.dropCaches();
    await this.write((c) => upsertRows(c, 'edges', EDGE_SPEC, EDGE_KEY, rows));
    return seen.size;
  }

  async getUnresolvedRefs(
    afterSeq = -1,
    limit = 1000,
    afterRefId?: string
  ): Promise<Array<UnresolvedReference & { refId: string; seq: number }>> {
    const params: unknown[] = [Math.trunc(afterSeq), Math.trunc(limit)];
    let cursorPred = 'seq > $1';
    if (afterRefId !== undefined) {
      params.push(afterRefId);
      cursorPred = '(seq > $1 OR (seq = $1 AND ref_id > $3))';
    }
    const rows = await this.q<{
      ref_id: string; seq: number; from_node_id: string; reference_name: string; reference_kind: string;
      line: number; col: number; candidates: string | null; file_path: string; language: string;
    }>(
      `SELECT ref_id, seq, from_node_id, reference_name, reference_kind, line, col,
              candidates, file_path, language
       FROM unresolved_refs
       WHERE status = 'pending' AND ${cursorPred}
       ORDER BY seq, ref_id LIMIT $2`,
      params
    );
    return rows.map((r) => ({
      refId: r.ref_id,
      seq: r.seq,
      fromNodeId: r.from_node_id,
      referenceName: r.reference_name,
      referenceKind: r.reference_kind as UnresolvedReference['referenceKind'],
      line: r.line,
      column: r.col,
      candidates: r.candidates ? (JSON.parse(r.candidates) as string[]) : undefined,
      filePath: r.file_path,
      language: r.language as Language,
    }));
  }

  async deleteRefsByIds(refIds: string[]): Promise<void> {
    if (refIds.length === 0) return;
    await this.q('DELETE FROM unresolved_refs WHERE ref_id = ANY($1::text[])', [refIds]);
  }

  async markRefsFailedByIds(refs: Array<{ refId: string; referenceName: string }>): Promise<void> {
    if (refs.length === 0) return;
    await this.q(
      `UPDATE unresolved_refs u SET status = 'failed', name_tail = v.tail
       FROM unnest($1::text[], $2::text[]) AS v(ref_id, tail) WHERE u.ref_id = v.ref_id`,
      [
        refs.map((r) => r.refId),
        refs.map((r) => pgText(clampIndexedString(r.referenceName.split('.').pop() ?? r.referenceName))),
      ]
    );
  }

  // ===========================================================================
  // Graph operations. SpannerStore runs these as GQL over the cg_graph
  // property graph. Here the walks are anchored, depth-bounded WITH RECURSIVE
  // queries and the rest are plain joins. As in GQL, every node in a match
  // must exist in `nodes`. Endpoint mapping (GQL text → SQL) is in
  // docs/design/postgres-backend.md.
  // ===========================================================================

  async gqlFlowWitnesses(seedId: string, sinkIds: string[]): Promise<Array<{ sink: string; hops: number; pathIds: string[] }>> {
    if (sinkIds.length === 0) return [];
    const rows = await this.flowWitnessRows([seedId], sinkIds);
    return rows.map((r) => ({ sink: r.sink, hops: r.hops, pathIds: r.path }));
  }

  async gqlFlowWitnessesMulti(
    seedIds: string[],
    sinkIds: string[]
  ): Promise<Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>> {
    const out = new Map<string, Array<{ sink: string; hops: number; pathIds: string[] }>>();
    for (const id of seedIds) out.set(id, []);
    if (seedIds.length === 0 || sinkIds.length === 0) return out;
    for (const r of await this.flowWitnessRows(seedIds, sinkIds)) {
      out.get(r.seed)?.push({ sink: r.sink, hops: r.hops, pathIds: r.path });
    }
    return out;
  }

  /**
   * `MATCH p = ANY SHORTEST (a)-[:calls]->{1,7}(b)`: per (seed, sink), one
   * shortest path. Two phases keep it polynomial (path enumeration would be
   * exponential in depth):
   *   1. BFS distances: (seed, node, depth) walk rows, deduped by UNION and
   *      capped at depth 7, reduced to MIN(depth).
   *   2. Witness: from each reached sink, step back to a predecessor exactly
   *      one level closer (lowest id wins, so the result is deterministic).
   * Ordered by hops DESC, like the GQL.
   */
  private async flowWitnessRows(
    seedIds: string[],
    sinkIds: string[]
  ): Promise<Array<{ seed: string; sink: string; hops: number; path: string[] }>> {
    return this.q<{ seed: string; sink: string; hops: number; path: string[] }>(
      `WITH RECURSIVE walk(seed, id, d) AS (
         SELECT n.id, n.id, 0 FROM nodes n WHERE n.id = ANY($1::text[])
         UNION
         SELECT w.seed, e.target, w.d + 1
         FROM walk w
         JOIN edges e ON e.id = w.id AND e.kind = 'calls'
         JOIN nodes t ON t.id = e.target
         WHERE w.d < 7
       ),
       dist AS (SELECT seed, id, MIN(d) AS d FROM walk GROUP BY seed, id),
       back(seed, sink, id, d, path) AS (
         SELECT seed, id, id, d, ARRAY[id] FROM dist
         WHERE id = ANY($2::text[]) AND id <> seed AND d >= 1
         UNION ALL
         SELECT b.seed, b.sink, p.id, p.d, p.id || b.path
         FROM back b
         CROSS JOIN LATERAL (
           SELECT pd.id, pd.d
           FROM edges e
           JOIN dist pd ON pd.seed = b.seed AND pd.id = e.id
           WHERE e.target = b.id AND e.kind = 'calls' AND pd.d = b.d - 1
           ORDER BY pd.id
           LIMIT 1
         ) p
         WHERE b.d > 0
       )
       SELECT seed, sink, cardinality(path) - 1 AS hops, path
       FROM back WHERE d = 0
       ORDER BY hops DESC, seed, sink`,
      [seedIds, sinkIds]
    );
  }

  /**
   * The ≤2-hop mixed-direction neighborhood (out, in, out-out, in-in,
   * out-in, in-out), the union of the six GQL TRAIL legs. TRAIL only forbids
   * reusing an edge, which at two hops can only bring back the anchor
   * itself, and the anchor is in the result set anyway. So plain joins are
   * exact. One query instead of six. On failure it returns just the
   * anchors, like the GQL legs' per-leg catch.
   */
  async gqlNeighborhoodIdsMulti(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    let rows: Array<{ id: string }> = [];
    try {
      rows = await this.q<{ id: string }>(
        `WITH a AS (SELECT n.id FROM nodes n WHERE n.id = ANY($1::text[])),
              o1 AS (SELECT DISTINCT e.target AS id FROM a JOIN edges e ON e.id = a.id JOIN nodes t ON t.id = e.target),
              i1 AS (SELECT DISTINCT e.id AS id FROM a JOIN edges e ON e.target = a.id)
         SELECT id FROM o1
         UNION SELECT id FROM i1
         UNION SELECT e.target FROM o1 JOIN edges e ON e.id = o1.id JOIN nodes t ON t.id = e.target
         UNION SELECT e.id FROM i1 JOIN edges e ON e.target = i1.id
         UNION SELECT e.id FROM o1 JOIN edges e ON e.target = o1.id
         UNION SELECT e.target FROM i1 JOIN edges e ON e.id = i1.id JOIN nodes t ON t.id = e.target`,
        [ids]
      );
    } catch {
      rows = [];
    }
    const out = new Set<string>(ids);
    for (const r of rows) out.add(r.id);
    return [...out];
  }

  async gqlNeighborhoodIds(id: string): Promise<string[]> {
    const all = await this.gqlNeighborhoodIdsMulti([id]);
    return all.filter((x) => x !== id);
  }

  /**
   * `MATCH ANY (a)-[e WHERE kind IN kinds]->{1,maxDepth}(n) RETURN DISTINCT
   * n.id` (or the incoming mirror). GQL's default path mode is WALK, so the
   * anchor itself is returned when a cycle leads back to it. (node, depth)
   * rows deduped by UNION bound the work at |V|·maxDepth.
   */
  async gqlDirectedClosureIds(
    id: string,
    direction: 'outgoing' | 'incoming',
    kinds: EdgeKind[],
    maxDepth: number
  ): Promise<string[]> {
    const step =
      direction === 'outgoing'
        ? 'SELECT e.target, w.d + 1 FROM walk w JOIN edges e ON e.id = w.id AND e.kind = ANY($2::text[]) JOIN nodes t ON t.id = e.target WHERE w.d < $3'
        : 'SELECT e.id, w.d + 1 FROM walk w JOIN edges e ON e.target = w.id AND e.kind = ANY($2::text[]) WHERE w.d < $3';
    const rows = await this.q<{ id: string }>(
      `WITH RECURSIVE walk(id, d) AS (
         SELECT n.id, 0 FROM nodes n WHERE n.id = $1
         UNION
         ${step}
       )
       SELECT DISTINCT id FROM walk WHERE d >= 1`,
      [id, kinds, Math.trunc(maxDepth)]
    );
    return rows.map((r) => r.id);
  }

  async gqlSupertypeImplCounts(ids: string[]): Promise<Array<{ node: string; supertype: string; implementers: number }>> {
    if (ids.length === 0) return [];
    return this.q<{ node: string; supertype: string; implementers: number }>(
      `SELECT e.id AS node, e.target AS supertype,
              (SELECT COUNT(*) FROM edges i
                WHERE i.target = e.target AND i.kind IN ('implements','extends')) AS implementers
       FROM edges e
       WHERE e.id = ANY($1::text[]) AND e.kind IN ('implements','extends')`,
      [ids]
    );
  }

  async gqlImplementerCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.q<{ node: string; c: number }>(
      `SELECT target AS node, COUNT(*) AS c FROM edges
       WHERE target = ANY($1::text[]) AND kind IN ('implements','extends')
       GROUP BY target`,
      [ids]
    );
    return new Map(rows.map((r) => [r.node, r.c]));
  }

  async gqlSynthEdges(ids: string[], limit = 64): Promise<Array<Edge & { sourceName: string; targetName: string }>> {
    if (ids.length === 0) return [];
    const rows = await this.q<PgEdgeRow & { source_name: string; target_name: string }>(
      `SELECT e.id AS source, e.target, e.kind, e.line, e.col, e.provenance, e.metadata,
              src.name AS source_name, tgt.name AS target_name
       FROM edges e
       JOIN nodes src ON src.id = e.id
       JOIN nodes tgt ON tgt.id = e.target
       WHERE e.provenance = 'heuristic'
         AND (e.id = ANY($1::text[]) OR e.target = ANY($1::text[]))
         AND e.kind IN ${SYNTH_KINDS}
       ORDER BY e.id, e.kind, e.target LIMIT $2`,
      [ids, Math.trunc(limit)]
    );
    return rows.map((r) => ({ ...rowToEdge(r), sourceName: r.source_name, targetName: r.target_name }));
  }

  async gqlHeuristicTouchIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.q<{ nid: string }>(
      `SELECT DISTINCT CASE WHEN e.id = ANY($1::text[]) THEN e.id ELSE e.target END AS nid
       FROM edges e
       WHERE (e.id = ANY($1::text[]) OR e.target = ANY($1::text[]))
         AND e.provenance = 'heuristic'
         AND e.kind IN ${SYNTH_KINDS}`,
      [ids]
    );
    return new Set(rows.map((r) => r.nid));
  }
}

/** `SpannerStore.open` hook target. The one place a PgStore poses as a
 *  SpannerStore. PublicShape guarantees the public surface matches. */
export function openPgStore(opts: SpannerStoreOptions): SpannerStore {
  return PgStore.open(opts) as unknown as SpannerStore;
}

/** `SpannerStore.create` hook target. */
export async function createPgStore(opts: SpannerStoreOptions): Promise<SpannerStore> {
  return (await PgStore.create(opts)) as unknown as SpannerStore;
}
