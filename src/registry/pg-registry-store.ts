/**
 * PostgreSQL implementation of the RegistryStore surface (pg-fork).
 *
 * `PgRegistryStore implements PublicShape<RegistryStore>`, so an upstream
 * change to RegistryStore's public API fails to compile here rather than
 * drifting. The upstream `RegistryStore.open`/`create`/`openOrCreate` hooks
 * return these instances through the single cast at the bottom of this file.
 *
 * The registry lives in the schema named like the Spanner registry database
 * (`codegraph-registry` by default). The job ledger is upstream's own
 * `JobLedger`, run through the transaction shim in pg-registry-txn.ts.
 *
 * Write model: BatchWrite's one-mutation-group-per-file becomes one
 * transaction per batch of files. Each file's old symbol rows are deleted
 * and its new rows and receipt written in the same transaction, so a receipt
 * still never exists without its data, and a replay converges.
 * Postgres has no per-commit mutation cap, so the oversized-file split (and
 * its `__pending__` sentinel receipt) is unnecessary here.
 */

import {
  asPgBackendError,
  createPgPool,
  quoteIdent,
  withPgTransaction,
  type PgPool,
  type PgPoolClient,
} from '../db/pg-client';
import { pgToConnectionProfile, toPgConnectionConfig } from '../db/pg-profile';
import type { PublicShape } from '../db/pg-store';
import type { SpannerRwTransaction } from '../db/spanner-client';
import {
  REGISTRY_DEFAULT_DATABASE,
  type GrpcLinkRow,
  type RegistryConfig,
  type RegistryFileBundle,
  type RegistryJobEventRow,
  type RegistryJobRow,
  type RegistryRepoRow,
  type RegistryStore,
  type SymbolLookup,
} from './registry-store';
import { GRPC_SYMBOL_PREFIX } from './grpc-links';
import { PG_REGISTRY_DDL } from './pg-registry-schema';
import { runPgRwTransaction } from './pg-registry-txn';

/** Spanner's ROW DELETION POLICY on index_jobs, as an explicit prune. */
const JOB_RETENTION_DAYS = 90;

/** Max symbol rows written per push transaction (files are never split). */
const PUSH_TXN_ROWS = 20_000;

function lastByKey<T>(rows: T[], key: (r: T) => string): T[] {
  const m = new Map<string, T>();
  for (const r of rows) m.set(key(r), r);
  return [...m.values()];
}

const stripNul = (s: string): string => (s.includes('\u0000') ? s.replace(/\u0000/g, '') : s);

export class PgRegistryStore implements PublicShape<RegistryStore> {
  private closed = false;

  private constructor(
    private readonly pool: PgPool,
    private readonly schema: string
  ) {}

  static open(cfg: RegistryConfig): PgRegistryStore {
    const profile = pgToConnectionProfile(cfg as unknown as Parameters<typeof pgToConnectionProfile>[0]);
    if (!profile) throw new Error('PgRegistryStore.open requires backend "postgres"');
    const schema = cfg.database ?? REGISTRY_DEFAULT_DATABASE;
    quoteIdent(schema);
    return new PgRegistryStore(createPgPool(toPgConnectionConfig(profile.endpoint), schema), schema);
  }

  /** Create the registry schema atomically (one DDL transaction) and open it.
   *  An existing schema surfaces as code 6. */
  static async create(cfg: RegistryConfig): Promise<PgRegistryStore> {
    const store = PgRegistryStore.open(cfg);
    try {
      await withPgTransaction(store.pool, async (c) => {
        await c.query(`CREATE SCHEMA ${quoteIdent(store.schema)}`);
        await c.query(`SET LOCAL search_path TO ${quoteIdent(store.schema)}`);
        for (const ddl of PG_REGISTRY_DDL) await c.query(ddl);
      });
    } catch (err) {
      await store.close().catch(() => undefined);
      throw asPgBackendError(err);
    }
    return store;
  }

  /** Open, creating the schema when absent. A racing creator's code 6 means
   *  someone else just built it: open that. */
  static async openOrCreate(cfg: RegistryConfig): Promise<PgRegistryStore> {
    const store = PgRegistryStore.open(cfg);
    try {
      await store.q('SELECT 1 AS one FROM repos LIMIT 1');
      return store;
    } catch (err) {
      if ((err as { grpcCode?: number }).grpcCode !== 5) {
        await store.close().catch(() => undefined);
        throw err;
      }
      await store.close().catch(() => undefined);
    }
    try {
      return await PgRegistryStore.create(cfg);
    } catch (err) {
      if ((err as { grpcCode?: number }).grpcCode !== 6) throw err;
      return PgRegistryStore.open(cfg);
    }
  }

  async runTransaction<T>(fn: (txn: SpannerRwTransaction) => Promise<T>): Promise<T> {
    return runPgRwTransaction(this.pool, fn);
  }

  async dropDatabase(): Promise<void> {
    try {
      await this.pool.query(`DROP SCHEMA ${quoteIdent(this.schema)} CASCADE`);
    } catch (err) {
      throw asPgBackendError(err);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  private async q<T>(sql: string, params?: unknown[]): Promise<T[]> {
    try {
      return (await this.pool.query<T>(sql, params)).rows;
    } catch (err) {
      throw asPgBackendError(err);
    }
  }

  private write<T>(fn: (c: PgPoolClient) => Promise<T>): Promise<T> {
    return withPgTransaction(this.pool, fn).catch((err) => {
      throw asPgBackendError(err);
    });
  }

  /** Register a repo (idempotent; refreshes only graph_database). Also runs
   *  the job-retention prune that Spanner's row deletion policy does on its
   *  own. The active job is never pruned. */
  async ensureRepo(repoId: string, info: { graphDatabase: string; gitRemote?: string; defaultBranch?: string }): Promise<void> {
    await this.write(async (c) => {
      await c.query(
        `INSERT INTO repos (repo_id, graph_database, git_remote, default_branch, writer_epoch, updated_at)
         VALUES ($1, $2, $3, $4, 0, clock_timestamp())
         ON CONFLICT (repo_id) DO UPDATE SET graph_database = EXCLUDED.graph_database, updated_at = clock_timestamp()`,
        [repoId, info.graphDatabase, info.gitRemote ?? null, info.defaultBranch ?? null]
      );
      await c.query(
        `DELETE FROM index_jobs j USING repos r
         WHERE j.repo_id = $1 AND r.repo_id = j.repo_id
           AND j.created_at < now() - make_interval(days => $2)
           AND j.job_id IS DISTINCT FROM r.active_job_id`,
        [repoId, JOB_RETENTION_DAYS]
      );
    });
  }

  async getRepoHeadSha(repoId: string): Promise<string | null> {
    const rows = await this.q<{ head_sha: string | null }>('SELECT head_sha FROM repos WHERE repo_id = $1', [repoId]);
    return rows[0]?.head_sha ?? null;
  }

  async listRepos(): Promise<RegistryRepoRow[]> {
    return this.q<RegistryRepoRow>(
      `SELECT repo_id, git_remote, default_branch, graph_database, languages,
              head_sha, extractor_version, artifact_policy, writer_epoch,
              active_job_id, updated_at
       FROM repos ORDER BY updated_at DESC`
    );
  }

  async listRecentJobs(repoId: string, limit = 20): Promise<RegistryJobRow[]> {
    return this.q<RegistryJobRow>(
      `SELECT job_id, epoch, kind, target_sha, corpus_hash, state, stage_detail,
              artifact_uri, error_stage, error_message, worker,
              heartbeat_at, created_at, finished_at
       FROM index_jobs WHERE repo_id = $1
       ORDER BY created_at DESC LIMIT $2`,
      [repoId, Math.trunc(limit)]
    );
  }

  async getJobEvents(repoId: string, jobId: string): Promise<RegistryJobEventRow[]> {
    return this.q<RegistryJobEventRow>(
      `SELECT seq, at_time, from_state, to_state, detail
       FROM job_events WHERE repo_id = $1 AND job_id = $2
       ORDER BY seq ASC`,
      [repoId, jobId]
    );
  }

  async getRegistryFiles(repoId: string): Promise<Map<string, string>> {
    const rows = await this.q<{ file_path: string; fingerprint: string }>(
      'SELECT file_path, fingerprint FROM registry_files WHERE repo_id = $1',
      [repoId]
    );
    return new Map(rows.map((r) => [r.file_path, r.fingerprint]));
  }

  async getExistingSymbolKeys(repoId: string, paths: string[]): Promise<{
    defKeys: Map<string, Buffer[]>;
    refKeys: Map<string, Array<{ hash: Buffer; edgeKind: string }>>;
  }> {
    const defKeys = new Map<string, Buffer[]>();
    const refKeys = new Map<string, Array<{ hash: Buffer; edgeKind: string }>>();
    for (let i = 0; i < paths.length; i += 500) {
      const batch = paths.slice(i, i + 500);
      const defs = await this.q<{ file_path: string; symbol_hash: Buffer }>(
        'SELECT file_path, symbol_hash FROM symbol_defs WHERE repo_id = $1 AND file_path = ANY($2::text[])',
        [repoId, batch]
      );
      for (const d of defs) {
        let list = defKeys.get(d.file_path);
        if (!list) defKeys.set(d.file_path, (list = []));
        list.push(d.symbol_hash);
      }
      const refs = await this.q<{ file_path: string; symbol_hash: Buffer; edge_kind: string }>(
        'SELECT file_path, symbol_hash, edge_kind FROM symbol_refs WHERE repo_id = $1 AND file_path = ANY($2::text[])',
        [repoId, batch]
      );
      for (const r of refs) {
        let list = refKeys.get(r.file_path);
        if (!list) refKeys.set(r.file_path, (list = []));
        list.push({ hash: r.symbol_hash, edgeKind: r.edge_kind });
      }
    }
    return { defKeys, refKeys };
  }

  /**
   * Push file bundles. Files are grouped into transactions of ≤ ~20k symbol
   * rows (never splitting a file). Each transaction deletes the files' old
   * symbol rows and writes the new rows and receipts. Removed files lose
   * their rows and receipt. `beforeRequest` (the fence/liveness check) runs
   * before every transaction. `existing` is unused: a set-based delete by
   * path replaces the keyed deletes that Spanner mutation groups need.
   */
  async pushFileBundles(
    repoId: string,
    bundles: RegistryFileBundle[],
    removed: string[],
    _existing: Awaited<ReturnType<RegistryStore['getExistingSymbolKeys']>>,
    beforeRequest?: () => Promise<void>
  ): Promise<void> {
    type Unit = { bundle?: RegistryFileBundle; removed?: string; rows: number };
    const units: Unit[] = [
      ...bundles.map((b) => ({ bundle: b, rows: b.defs.length + b.refs.length + 1 })),
      ...removed.map((p) => ({ removed: p, rows: 1 })),
    ];
    const txns: Unit[][] = [];
    let cur: Unit[] = [];
    let curRows = 0;
    for (const u of units) {
      if (cur.length > 0 && curRows + u.rows > PUSH_TXN_ROWS) {
        txns.push(cur);
        cur = [];
        curRows = 0;
      }
      cur.push(u);
      curRows += u.rows;
    }
    if (cur.length > 0) txns.push(cur);

    const failAfter = process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER !== undefined
      ? Number(process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER) : null;
    let sent = 0;
    for (const txn of txns) {
      if (failAfter !== null && sent >= failAfter) {
        throw new Error(`SPANNERCG_TEST_REGISTRY_FAIL_AFTER tripped after ${sent} requests`);
      }
      if (beforeRequest) await beforeRequest();
      await this.write(async (c) => {
        const paths = txn.map((u) => u.bundle?.path ?? u.removed!);
        await c.query('DELETE FROM symbol_defs WHERE repo_id = $1 AND file_path = ANY($2::text[])', [repoId, paths]);
        await c.query('DELETE FROM symbol_refs WHERE repo_id = $1 AND file_path = ANY($2::text[])', [repoId, paths]);
        const live = txn.filter((u) => u.bundle).map((u) => u.bundle!);
        const defs = lastByKey(
          live.flatMap((b) => b.defs.map((d) => ({ path: b.path, d }))),
          (x) => `${x.path}\u0000${x.d.symbolHash.toString('hex')}`
        );
        if (defs.length > 0) {
          await c.query(
            `INSERT INTO symbol_defs (repo_id, file_path, symbol_hash, symbol_norm, symbol_full, node_id, kind)
             SELECT $1, * FROM unnest($2::text[], $3::bytea[], $4::text[], $5::text[], $6::text[], $7::text[])`,
            [
              repoId,
              defs.map((x) => x.path),
              defs.map((x) => x.d.symbolHash),
              defs.map((x) => stripNul(x.d.symbolNorm)),
              defs.map((x) => stripNul(x.d.symbolFull)),
              defs.map((x) => x.d.nodeId),
              defs.map((x) => x.d.kind),
            ]
          );
        }
        const refs = lastByKey(
          live.flatMap((b) => b.refs.map((r) => ({ path: b.path, r }))),
          (x) => `${x.path}\u0000${x.r.symbolHash.toString('hex')}\u0000${x.r.edgeKind}`
        );
        if (refs.length > 0) {
          await c.query(
            `INSERT INTO symbol_refs (repo_id, file_path, symbol_hash, edge_kind, symbol_norm, version_ref, node_id, occ_count, first_line)
             SELECT $1, f, h, k, n, NULL, id, oc, fl
             FROM unnest($2::text[], $3::bytea[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::bigint[])
               AS t(f, h, k, n, id, oc, fl)`,
            [
              repoId,
              refs.map((x) => x.path),
              refs.map((x) => x.r.symbolHash),
              refs.map((x) => x.r.edgeKind),
              refs.map((x) => stripNul(x.r.symbolNorm)),
              refs.map((x) => x.r.nodeId),
              refs.map((x) => Math.trunc(x.r.occCount)),
              refs.map((x) => (x.r.firstLine === null ? null : Math.trunc(x.r.firstLine))),
            ]
          );
        }
        const receipts = lastByKey(live, (b) => b.path);
        if (receipts.length > 0) {
          await c.query(
            `INSERT INTO registry_files (repo_id, file_path, fingerprint)
             SELECT $1, * FROM unnest($2::text[], $3::text[])
             ON CONFLICT (repo_id, file_path) DO UPDATE SET fingerprint = EXCLUDED.fingerprint`,
            [repoId, receipts.map((b) => b.path), receipts.map((b) => b.fingerprint)]
          );
        }
        const gone = txn.filter((u) => u.removed !== undefined).map((u) => u.removed!);
        if (gone.length > 0) {
          await c.query('DELETE FROM registry_files WHERE repo_id = $1 AND file_path = ANY($2::text[])', [repoId, gone]);
        }
      });
      sent++;
    }
  }

  /** Repo purge: bounded chunked deletes, children first, root row last.
   *  Each table drains in pages, so progress is reportable and no single
   *  transaction grows unbounded. */
  async purgeRepo(
    repoId: string,
    onProgress?: (table: string, deleted: number) => void
  ): Promise<{ refs: number; defs: number; files: number; jobs: number }> {
    const drain = async (table: string, key: string, page: number): Promise<number> => {
      let total = 0;
      for (;;) {
        const res = await this.q<{ n: number }>(
          `WITH gone AS (
             DELETE FROM ${table} WHERE (${key}) IN (
               SELECT ${key} FROM ${table} WHERE repo_id = $1 LIMIT ${page}
             ) RETURNING 1
           ) SELECT COUNT(*) AS n FROM gone`,
          [repoId]
        );
        const n = res[0]?.n ?? 0;
        if (n === 0) return total;
        total += n;
        onProgress?.(table, total);
      }
    };
    const refs = await drain('symbol_refs', 'repo_id, file_path, symbol_hash, edge_kind', 20_000);
    const defs = await drain('symbol_defs', 'repo_id, file_path, symbol_hash', 20_000);
    const files = await drain('registry_files', 'repo_id, file_path', 20_000);
    const jobs = await drain('index_jobs', 'repo_id, job_id', 100); // job children cascade
    await this.q('DELETE FROM repos WHERE repo_id = $1', [repoId]);
    return { refs, defs, files, jobs };
  }

  async getRepo(repoId: string): Promise<RegistryRepoRow | null> {
    const rows = await this.q<RegistryRepoRow>(
      `SELECT repo_id, git_remote, default_branch, graph_database, languages,
              head_sha, extractor_version, artifact_policy, writer_epoch,
              active_job_id, updated_at
       FROM repos WHERE repo_id = $1`,
      [repoId]
    );
    return rows[0] ?? null;
  }

  async countRepoData(repoId: string): Promise<{ files: number; defs: number; refs: number; jobs: number }> {
    const one = async (table: string): Promise<number> => {
      const r = await this.q<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE repo_id = $1`, [repoId]);
      return Number(r[0]?.n ?? 0);
    };
    const [files, defs, refs, jobs] = await Promise.all([
      one('registry_files'), one('symbol_defs'), one('symbol_refs'), one('index_jobs'),
    ]);
    return { files, defs, refs, jobs };
  }

  async lookupSymbol(symbolHash: Buffer): Promise<SymbolLookup> {
    const defs = await this.q<{ repo_id: string; file_path: string; symbol_norm: string; node_id: string; kind: string | null }>(
      'SELECT repo_id, file_path, symbol_norm, node_id, kind FROM symbol_defs WHERE symbol_hash = $1',
      [symbolHash]
    );
    const refs = await this.q<{ repo_id: string; file_path: string; symbol_norm: string; edge_kind: string; node_id: string; occ_count: number; first_line: number | null }>(
      'SELECT repo_id, file_path, symbol_norm, edge_kind, node_id, occ_count, first_line FROM symbol_refs WHERE symbol_hash = $1',
      [symbolHash]
    );
    return {
      defs: defs.map((d) => ({ repoId: d.repo_id, filePath: d.file_path, symbolNorm: d.symbol_norm, nodeId: d.node_id, kind: d.kind ?? null })),
      refs: refs.map((r) => ({ repoId: r.repo_id, filePath: r.file_path, symbolNorm: r.symbol_norm, edgeKind: r.edge_kind, nodeId: r.node_id, occCount: Number(r.occ_count), firstLine: r.first_line === null ? null : Number(r.first_line) })),
    };
  }

  /** The gRPC link rows (grpc-links.ts) of a set of files in one repo. Same
   *  shape as lookupSymbol. Reads by primary-key prefix. */
  async getGrpcRows(repoId: string, paths: string[]): Promise<SymbolLookup> {
    const params = [repoId, paths, GRPC_SYMBOL_PREFIX];
    const [defs, refs] = await Promise.all([
      this.q<{ file_path: string; symbol_norm: string; node_id: string; kind: string | null }>(
        `SELECT file_path, symbol_norm, node_id, kind FROM symbol_defs
         WHERE repo_id = $1 AND file_path = ANY($2::text[]) AND starts_with(symbol_norm, $3)`,
        params
      ),
      this.q<{ file_path: string; symbol_norm: string; edge_kind: string; node_id: string; occ_count: number; first_line: number | null }>(
        `SELECT file_path, symbol_norm, edge_kind, node_id, occ_count, first_line FROM symbol_refs
         WHERE repo_id = $1 AND file_path = ANY($2::text[]) AND starts_with(symbol_norm, $3)`,
        params
      ),
    ]);
    return {
      defs: defs.map((d) => ({ repoId, filePath: d.file_path, symbolNorm: d.symbol_norm, nodeId: d.node_id, kind: d.kind ?? null })),
      refs: refs.map((r) => ({ repoId, filePath: r.file_path, symbolNorm: r.symbol_norm, edgeKind: r.edge_kind, nodeId: r.node_id, occCount: Number(r.occ_count), firstLine: r.first_line === null ? null : Number(r.first_line) })),
    };
  }

  /** Every gRPC call whose handler is in another repo, instance-wide. No index
   *  covers `symbol_norm`, so this scans symbol_refs: do not call it per poll. */
  async listGrpcLinks(): Promise<GrpcLinkRow[]> {
    const rows = await this.q<{ symbol_norm: string; caller_repo: string; caller_file: string; first_line: number | null; handler_repo: string; handler_file: string; node_id: string }>(
      `SELECT r.symbol_norm, r.repo_id AS caller_repo, r.file_path AS caller_file, r.first_line,
              d.repo_id AS handler_repo, d.file_path AS handler_file, d.node_id
       FROM symbol_refs r JOIN symbol_defs d ON d.symbol_hash = r.symbol_hash
       WHERE starts_with(r.symbol_norm, $1) AND r.edge_kind = 'calls' AND r.repo_id <> d.repo_id`,
      [GRPC_SYMBOL_PREFIX]
    );
    return rows.map((r) => ({
      symbolNorm: r.symbol_norm,
      callerRepoId: r.caller_repo, callerFile: r.caller_file, callerLine: r.first_line === null ? null : Number(r.first_line),
      handlerRepoId: r.handler_repo, handlerFile: r.handler_file, handlerNodeId: r.node_id,
    }));
  }
}

/** `RegistryStore.open` hook target: the one place a PgRegistryStore poses
 *  as a RegistryStore (PublicShape keeps the surfaces identical). */
export function openPgRegistryStore(cfg: RegistryConfig): RegistryStore {
  return PgRegistryStore.open(cfg) as unknown as RegistryStore;
}

export async function createPgRegistryStore(cfg: RegistryConfig): Promise<RegistryStore> {
  return (await PgRegistryStore.create(cfg)) as unknown as RegistryStore;
}

export async function openOrCreatePgRegistryStore(cfg: RegistryConfig): Promise<RegistryStore> {
  return (await PgRegistryStore.openOrCreate(cfg)) as unknown as RegistryStore;
}
