/**
 * The Spanner read-write transaction shim for the Postgres registry
 * (pg-fork).
 *
 * The upstream `JobLedger` runs UNCHANGED against PgRegistryStore. Its
 * fencing logic stays upstream, so upstream fixes reach the fork without
 * porting. To make that work, `PgRegistryStore.runTransaction` hands the
 * callback an object implementing upstream's `SpannerRwTransaction` with
 * Spanner semantics:
 *
 *   - Each attempt is ONE `SERIALIZABLE` Postgres transaction. On
 *     serialization failure (40001) or deadlock (40P01), the WHOLE callback
 *     reruns with a fresh transaction and an empty write buffer, as Spanner
 *     does on ABORTED. That is bounded, and the last failure surfaces as a
 *     SpannerBackendError.
 *   - `insert`/`update`/`upsert`/`deleteRows` only BUFFER. `commit()` applies
 *     the buffer in order, so reads inside the transaction never see its own
 *     buffered writes, as on Spanner. Then it commits.
 *       insert → INSERT (a duplicate key surfaces as code 6)
 *       update → UPDATE … WHERE <pk> (zero rows surfaces as code 5)
 *       upsert → INSERT … ON CONFLICT (<pk>) DO UPDATE of the given columns only
 *     `'spanner.commit_timestamp()'` becomes ONE timestamp taken in commit()
 *     and bound everywhere in that transaction, as Spanner stamps every
 *     write of a commit alike.
 *   - `end()` without `commit()` rolls back, and so does a callback that
 *     returns or throws without committing.
 *   - `run({sql, params})` looks up the exact GoogleSQL text, whitespace
 *     normalized, in PG_LEDGER_STATEMENTS: a hand-written Postgres version of
 *     each ledger statement. Unknown text THROWS, naming the statement; it
 *     never guesses. __tests__/registry-ledger-pg.test.ts extracts every
 *     `sql:` literal from job-ledger.ts and fails `npm test` when upstream
 *     changes one that isn't mapped here.
 */

import { asPgBackendError, isPgRetryable, pgErrorToGrpcCode, rollbackAfter, type PgPool, type PgPoolClient } from '../db/pg-client';
import type { SpannerRwTransaction } from '../db/spanner-client';
import { SpannerBackendError } from '../errors';
import { PG_REGISTRY_KEYS } from './pg-registry-schema';

const COMMIT_TS = 'spanner.commit_timestamp()';

export function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

interface PgStatement {
  /** Postgres SQL with positional `$n` parameters. */
  text: string;
  /** Spanner `@name` for each `$n`, in order. */
  params: string[];
}

/** age_ms: TIMESTAMP_DIFF(CURRENT_TIMESTAMP(), ts, MILLISECOND), truncated toward zero. */
const AGE_MS = 'trunc(extract(epoch FROM (now() - heartbeat_at)) * 1000)::bigint';

/** GoogleSQL text in job-ledger.ts (normalized) → its Postgres version. */
export const PG_LEDGER_STATEMENTS: ReadonlyMap<string, PgStatement> = new Map(
  (
    [
      [
        `SELECT writer_epoch, active_job_id, head_sha, artifact_policy,
                CURRENT_TIMESTAMP() AS now FROM repos WHERE repo_id = @repo`,
        {
          text: 'SELECT writer_epoch, active_job_id, head_sha, artifact_policy, now() AS now FROM repos WHERE repo_id = $1',
          params: ['repo'],
        },
      ],
      [
        `SELECT state, epoch, heartbeat_at,
                TIMESTAMP_DIFF(CURRENT_TIMESTAMP(), heartbeat_at, MILLISECOND) AS age_ms
         FROM index_jobs WHERE repo_id = @repo AND job_id = @job`,
        {
          text: `SELECT state, epoch, heartbeat_at, ${AGE_MS} AS age_ms FROM index_jobs WHERE repo_id = $1 AND job_id = $2`,
          params: ['repo', 'job'],
        },
      ],
      [
        'SELECT file_path FROM job_planned_files WHERE repo_id = @repo AND job_id = @job',
        {
          text: 'SELECT file_path FROM job_planned_files WHERE repo_id = $1 AND job_id = $2 ORDER BY seq',
          params: ['repo', 'job'],
        },
      ],
      [
        'SELECT COALESCE(MAX(seq), 0) AS m FROM job_events WHERE repo_id = @repo AND job_id = @job',
        {
          text: 'SELECT COALESCE(MAX(seq), 0) AS m FROM job_events WHERE repo_id = $1 AND job_id = $2',
          params: ['repo', 'job'],
        },
      ],
      [
        `SELECT j.state AS state, j.epoch AS epoch, r.writer_epoch AS writer_epoch
         FROM index_jobs j JOIN repos r ON r.repo_id = j.repo_id
         WHERE j.repo_id = @repo AND j.job_id = @job`,
        {
          text:
            'SELECT j.state AS state, j.epoch AS epoch, r.writer_epoch AS writer_epoch ' +
            'FROM index_jobs j JOIN repos r ON r.repo_id = j.repo_id WHERE j.repo_id = $1 AND j.job_id = $2',
          params: ['repo', 'job'],
        },
      ],
      [
        `SELECT j.epoch AS epoch, r.writer_epoch AS writer_epoch FROM index_jobs j
         JOIN repos r ON r.repo_id = j.repo_id WHERE j.repo_id = @repo AND j.job_id = @job`,
        {
          text:
            'SELECT j.epoch AS epoch, r.writer_epoch AS writer_epoch FROM index_jobs j ' +
            'JOIN repos r ON r.repo_id = j.repo_id WHERE j.repo_id = $1 AND j.job_id = $2',
          params: ['repo', 'job'],
        },
      ],
      [
        'SELECT artifact_policy FROM repos WHERE repo_id = @repo',
        { text: 'SELECT artifact_policy FROM repos WHERE repo_id = $1', params: ['repo'] },
      ],
    ] as Array<[string, PgStatement]>
  ).map(([k, v]) => [normalizeSql(k), v])
);

type BufferedWrite =
  | { op: 'insert' | 'update' | 'upsert'; table: string; rows: Array<Record<string, unknown>> }
  | { op: 'delete'; table: string; keys: Array<string | Array<string | number | Buffer>> };

const SAFE_COLUMN = /^[a-z_][a-z0-9_]*$/;

function keyColumns(table: string): readonly string[] {
  const key = PG_REGISTRY_KEYS[table];
  if (!key) throw new SpannerBackendError(`Postgres registry shim: unknown table "${table}"`, 3);
  return key;
}

function columnsOf(row: Record<string, unknown>): string[] {
  const cols = Object.keys(row);
  for (const c of cols) {
    if (!SAFE_COLUMN.test(c)) throw new SpannerBackendError(`Postgres registry shim: bad column name "${c}"`, 3);
  }
  return cols;
}

/** The wire protocol's limit on parameters per statement. */
const MAX_PARAMS = 65_535;

/**
 * Group consecutive rows into multi-row INSERTs, keeping their order. A new
 * group starts when the columns change, at the parameter limit, and on a
 * repeated key, because one ON CONFLICT statement can't touch a row twice.
 */
export function insertBatches(
  rows: Array<Record<string, unknown>>,
  key: readonly string[]
): Array<Array<Record<string, unknown>>> {
  const batches: Array<Array<Record<string, unknown>>> = [];
  let shape = '';
  let keys = new Set<string>();
  for (const row of rows) {
    const cols = Object.keys(row);
    const rowShape = cols.join(',');
    const rowKey = JSON.stringify(key.map((k) => row[k]));
    const current = batches[batches.length - 1];
    if (!current || rowShape !== shape || keys.has(rowKey) || (current.length + 1) * cols.length > MAX_PARAMS) {
      batches.push([row]);
      shape = rowShape;
      keys = new Set([rowKey]);
    } else {
      current.push(row);
      keys.add(rowKey);
    }
  }
  return batches;
}

class PgRwTransaction implements SpannerRwTransaction {
  private readonly writes: BufferedWrite[] = [];
  committed = false;
  ended = false;

  constructor(private readonly client: PgPoolClient) {}

  async run(query: { sql: string; params?: Record<string, unknown>; json?: boolean }): Promise<[Array<Record<string, unknown>>]> {
    this.assertOpen();
    const key = normalizeSql(query.sql);
    const stmt = PG_LEDGER_STATEMENTS.get(key);
    if (!stmt) {
      throw new SpannerBackendError(
        `Postgres registry shim has no translation for this statement (add it to PG_LEDGER_STATEMENTS in ` +
          `src/registry/pg-registry-txn.ts): ${key}`,
        12
      );
    }
    const values = stmt.params.map((name) => {
      if (!query.params || !(name in query.params)) {
        throw new SpannerBackendError(`Postgres registry shim: missing parameter @${name} for: ${key}`, 3);
      }
      return query.params[name];
    });
    const res = await this.client.query<Record<string, unknown>>(stmt.text, values);
    return [res.rows];
  }

  insert(table: string, rows: Record<string, unknown> | Array<Record<string, unknown>>): void {
    this.buffer({ op: 'insert', table, rows: Array.isArray(rows) ? rows : [rows] });
  }

  update(table: string, rows: Record<string, unknown> | Array<Record<string, unknown>>): void {
    this.buffer({ op: 'update', table, rows: Array.isArray(rows) ? rows : [rows] });
  }

  upsert(table: string, rows: Record<string, unknown> | Array<Record<string, unknown>>): void {
    this.buffer({ op: 'upsert', table, rows: Array.isArray(rows) ? rows : [rows] });
  }

  deleteRows(table: string, keys: Array<string | Array<string | number | Buffer>>): void {
    this.buffer({ op: 'delete', table, keys });
  }

  /** Apply the buffer in order with one commit timestamp, then COMMIT. */
  async commit(): Promise<unknown> {
    this.assertOpen();
    const tsRes = await this.client.query<{ ts: string }>('SELECT clock_timestamp() AS ts');
    const ts = tsRes.rows[0]!.ts;
    const bind = (v: unknown): unknown => (v === COMMIT_TS ? ts : v);
    for (const w of this.writes) {
      const key = keyColumns(w.table);
      if (w.op === 'delete') {
        for (const k of w.keys) {
          const parts = Array.isArray(k) ? k : [k];
          const where = key.map((c, i) => `${c} = $${i + 1}`).join(' AND ');
          await this.client.query(`DELETE FROM ${w.table} WHERE ${where}`, parts);
        }
        continue;
      }
      for (const row of w.rows) {
        for (const k of key) {
          if (!(k in row)) {
            throw new SpannerBackendError(`Postgres registry shim: ${w.op} on ${w.table} is missing key column ${k}`, 3);
          }
        }
      }
      if (w.op !== 'update') {
        for (const batch of insertBatches(w.rows, key)) await this.insertBatch(w.op, w.table, key, batch, bind);
        continue;
      }
      for (const row of w.rows) {
        const cols = columnsOf(row);
        const values = cols.map((c) => bind(row[c]));
        const setCols = cols.filter((c) => !key.includes(c));
        if (setCols.length === 0) continue;
        const set = setCols.map((c) => `${c} = $${cols.indexOf(c) + 1}`).join(', ');
        const where = key.map((c) => `${c} = $${cols.indexOf(c) + 1}`).join(' AND ');
        const res = await this.client.query(`UPDATE ${w.table} SET ${set} WHERE ${where}`, values);
        if (res.rowCount === 0) {
          throw new SpannerBackendError(
            `Row to update not found in ${w.table} (${key.map((c) => `${c}=${String(row[c])}`).join(', ')})`,
            5
          );
        }
      }
    }
    await this.client.query('COMMIT');
    this.committed = true;
    return [{ commitTimestamp: ts }];
  }

  end(): void {
    this.ended = true;
  }

  /** One multi-row INSERT for rows that share their columns. */
  private async insertBatch(
    op: 'insert' | 'upsert',
    table: string,
    key: readonly string[],
    rows: Array<Record<string, unknown>>,
    bind: (v: unknown) => unknown
  ): Promise<void> {
    const cols = columnsOf(rows[0]!);
    const values = rows.flatMap((row) => cols.map((c) => bind(row[c])));
    const tuples = rows.map((_, r) => `(${cols.map((_c, i) => `$${r * cols.length + i + 1}`).join(', ')})`).join(', ');
    let sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES ${tuples}`;
    if (op === 'upsert') {
      const setCols = cols.filter((c) => !key.includes(c));
      sql += setCols.length === 0
        ? ` ON CONFLICT (${key.join(', ')}) DO NOTHING`
        : ` ON CONFLICT (${key.join(', ')}) DO UPDATE SET ${setCols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`;
    }
    await this.client.query(sql, values);
  }

  private buffer(w: BufferedWrite): void {
    this.assertOpen();
    keyColumns(w.table);
    this.writes.push(w);
  }

  private assertOpen(): void {
    if (this.committed || this.ended) {
      throw new SpannerBackendError('Postgres registry shim: transaction already committed or ended', 9);
    }
  }
}

/** Bounded rerun of the whole callback on 40001/40P01. */
const MAX_ATTEMPTS = Math.max(1, Number(process.env.SPANNERCG_PG_TXN_ATTEMPTS ?? 12) || 12);

export async function runPgRwTransaction<T>(
  pool: PgPool,
  fn: (txn: SpannerRwTransaction) => Promise<T>
): Promise<T> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let client: PgPoolClient;
    try {
      client = await pool.connect();
    } catch (err) {
      throw asPgBackendError(err);
    }
    let broken = false;
    const txn = new PgRwTransaction(client);
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const out = await fn(txn);
      if (!txn.committed) await client.query('ROLLBACK');
      return out;
    } catch (err) {
      if (!txn.committed) broken = await rollbackAfter(client, err);
      if (!isPgRetryable(err)) {
        // Driver errors carry a SQLSTATE or a known message: map them. The
        // callback's own errors (e.g. "repo not registered") pass through.
        const fromDriver = typeof (err as { code?: unknown })?.code === 'string' || pgErrorToGrpcCode(err) !== undefined;
        throw fromDriver ? asPgBackendError(err) : err;
      }
      lastErr = err;
    } finally {
      client.release(broken);
    }
    // Jittered backoff before re-running the whole callback.
    await new Promise((r) => setTimeout(r, Math.min(1000, 5 * 2 ** attempt) * (0.5 + Math.random())));
  }
  const wrapped = asPgBackendError(lastErr);
  throw new SpannerBackendError(
    `Registry transaction kept conflicting (${MAX_ATTEMPTS} attempts): ${wrapped.message}`,
    10
  );
}
