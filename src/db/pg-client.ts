/**
 * PostgreSQL driver seam for the fork's `postgres` backend (pg-fork).
 *
 * The only file in src/ that loads the `pg` driver (enforced by
 * __tests__/pg-architecture-guards.test.ts). It mirrors how spanner-client.ts
 * treats `@google-cloud/spanner`:
 *   - `pg` is lazy-required, so importing this module never loads the driver.
 *     Only constructing a pool does.
 *   - The driver is described by minimal structural types, so the fork needs
 *     no `@types/pg`.
 *
 * It also owns the two cross-cutting helpers every pg-* file shares:
 *   - `quoteIdent`, the ONE place an SQL identifier is quoted;
 *   - `asPgBackendError`, which maps SQLSTATE and socket errors to the gRPC
 *     codes the upstream callers branch on (5 NOT_FOUND, 6 ALREADY_EXISTS,
 *     14 UNAVAILABLE, …).
 */

import { SpannerBackendError } from '../errors';

// ---------------------------------------------------------------------------
// Minimal structural types for `pg`
// ---------------------------------------------------------------------------

export interface PgQueryResult<T> {
  rows: T[];
  rowCount: number | null;
}

export interface PgQueryable {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<T>>;
}

export interface PgPoolClient extends PgQueryable {
  release(err?: Error | boolean): void;
}

export interface PgPool extends PgQueryable {
  connect(): Promise<PgPoolClient>;
  end(): Promise<void>;
}

/** The driver's own pool and client, seen only by createPgPool. */
interface DriverClient {
  on(event: 'error', listener: (err: Error) => void): unknown;
  end(): Promise<void>;
}

interface DriverPool extends PgPool {
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'connect' | 'remove', listener: (client: DriverClient) => void): unknown;
}

interface PgTypes {
  getTypeParser(oid: number, format?: string): (value: string) => unknown;
}

interface PgModule {
  Pool: new (config: Record<string, unknown>) => DriverPool;
  types: PgTypes;
}

/** Driver-level connection settings, built by pg-profile.ts from the URL. */
export interface PgConnectionConfig {
  host: string;
  port: number;
  database: string;
  user?: string;
  /** Resolved lazily, only when the server asks for a password. */
  password: () => Promise<string | undefined>;
  ssl: false | { rejectUnauthorized: true; ca?: string; servername?: string };
}

let cachedModule: PgModule | null = null;

export function loadPgModule(): PgModule {
  if (cachedModule) return cachedModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedModule = require('pg') as PgModule;
  } catch {
    throw new SpannerBackendError(
      'The PostgreSQL backend needs the "pg" package, which is not installed. Run `npm install pg`.',
      14
    );
  }
  return cachedModule;
}

/** Postgres OIDs whose default text parsing doesn't match Spanner JSON mode. */
const OID_INT8 = 20;
const OID_TIMESTAMPTZ = 1184;

/**
 * Spanner's JSON mode returns INT64 as a JS number and TIMESTAMP as an
 * RFC 3339 string. Matching that keeps every upstream consumer of store rows
 * working unchanged. `pg` would give a string for int8 and a Date for
 * timestamptz.
 */
function spannerCompatibleTypes(mod: PgModule): PgTypes {
  return {
    getTypeParser(oid: number, format?: string) {
      if (format === undefined || format === 'text') {
        if (oid === OID_INT8) return (v: string) => Number(v);
        if (oid === OID_TIMESTAMPTZ) return pgTimestampToIso;
      }
      return mod.types.getTypeParser(oid, format);
    },
  };
}

/** `2026-12-21 10:00:00.123456+00` (session TimeZone=UTC) → `2026-12-21T10:00:00.123456Z`. */
export function pgTimestampToIso(v: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)\+00$/.exec(v);
  if (m) return `${m[1]}T${m[2]}Z`;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : d.toISOString();
}

/** How much longer than the server's statement_timeout the client waits, so
 *  the server's own answer wins whenever the network is alive. */
const QUERY_TIMEOUT_MARGIN_MS = 5_000;
/** Node fires timers longer than this immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long end() waits for in-flight queries before cutting their sockets. */
const CLOSE_GRACE_MS = 5_000;

/**
 * Server-side limit on a transaction left idle by a frozen client (a laptop
 * asleep mid-write), after which the server drops it and its row locks. It
 * must stay below the job TTL (job-ledger.ts), so the locks are gone before
 * a successor may claim the repo.
 */
function idleInTransactionTimeoutMs(): number {
  const ttlMs = Math.max(5_000, Number(process.env.SPANNERCG_JOB_TTL_MS) || 300_000);
  return Math.min(60_000, Math.trunc(ttlMs / 2));
}

/** A FIFO semaphore. Taking a free slot is synchronous, so a query issued
 *  just before `end()` still reaches the pool first. */
function createSlots(max: number): { take(): void | Promise<void>; free(): void } {
  let available = max;
  const waiting: Array<() => void> = [];
  return {
    take() {
      if (available > 0) {
        available--;
        return undefined;
      }
      return new Promise<void>((resolve) => waiting.push(resolve));
    },
    free() {
      const next = waiting.shift();
      if (next) next();
      else available++;
    },
  };
}

/** Each sampled repo opens its own pool, so sampling a whole catalog at once
 *  would exceed the server's max_connections (default 100). */
const MAX_SAMPLED_REPOS = 4;

/** `collectPortalData` hook: bound how many repos are sampled at once on
 *  Postgres. Other backends get `sample` back unchanged. */
export function pgLimitSampling<A, R>(
  backend: string | null | undefined,
  sample: (arg: A) => Promise<R>
): (arg: A) => Promise<R> {
  if (backend !== 'postgres') return sample;
  const slots = createSlots(MAX_SAMPLED_REPOS);
  return async (arg) => {
    const wait = slots.take();
    if (wait) await wait;
    try {
      return await sample(arg);
    } finally {
      slots.free();
    }
  };
}

/**
 * Build a lazily connecting pool whose sessions resolve unqualified table
 * names in `schema` (one schema per Spanner "database"). Constructing it
 * does no I/O. The first query opens the first connection, and a connect
 * failure surfaces there as code 14.
 *
 * Callers queue for a connection HERE, not in pg-pool: pg-pool would apply
 * connectionTimeoutMillis to that wait and report a busy pool as an
 * unreachable server.
 */
export function createPgPool(conn: PgConnectionConfig, schema: string): PgPool {
  const mod = loadPgModule();
  const max = Math.min(64, Math.max(1, Math.trunc(Number(process.env.SPANNERCG_PG_POOL_MAX ?? 8)) || 8));
  const statementTimeoutMs = Number(process.env.SPANNERCG_PG_STATEMENT_TIMEOUT_MS ?? 120_000);
  const pool = new mod.Pool({
    host: conn.host,
    port: conn.port,
    database: conn.database,
    ...(conn.user ? { user: conn.user } : {}),
    password: conn.password,
    ssl: conn.ssl,
    max,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: Number(process.env.SPANNERCG_PG_CONNECT_TIMEOUT_MS ?? 10_000),
    statement_timeout: statementTimeoutMs,
    // The server's timeout reply never arrives over a dead network.
    ...(statementTimeoutMs > 0
      ? { query_timeout: Math.min(MAX_TIMER_MS, statementTimeoutMs + QUERY_TIMEOUT_MARGIN_MS) }
      : {}),
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,
    idle_in_transaction_session_timeout: idleInTransactionTimeoutMs(),
    application_name: 'spannercg',
    options: `-c search_path=${searchPathValue(schema)} -c TimeZone=UTC`,
    types: spannerCompatibleTypes(mod),
  });
  // An idle client dying (server restart) must not crash the process; the
  // next query reconnects or surfaces code 14.
  pool.on('error', () => undefined);
  const clients = new Set<DriverClient>();
  pool.on('connect', (client) => {
    clients.add(client);
    // pg-pool drops its own listener while a client is checked out. Without
    // this one, a connection lost mid-transaction is an uncaught exception.
    // The failure still surfaces: the transaction's next query rejects.
    client.on('error', () => undefined);
  });
  pool.on('remove', (client) => clients.delete(client));

  const slots = createSlots(max);
  return {
    async query<T>(text: string, values?: unknown[]): Promise<PgQueryResult<T>> {
      const wait = slots.take();
      if (wait) await wait;
      try {
        return await pool.query<T>(text, values);
      } finally {
        slots.free();
      }
    },
    async connect(): Promise<PgPoolClient> {
      const wait = slots.take();
      if (wait) await wait;
      let client: PgPoolClient;
      try {
        client = await pool.connect();
      } catch (err) {
        slots.free();
        throw err;
      }
      // pg-pool installs a fresh `release` on every checkout, and it throws
      // on a second call, so the slot is freed once.
      const release = client.release;
      client.release = (err) => {
        release(err);
        slots.free();
      };
      return client;
    },
    async end(): Promise<void> {
      // pool.end() waits for busy clients, and one on a dead network stays busy.
      const cut = setTimeout(() => {
        for (const client of clients) void client.end();
      }, CLOSE_GRACE_MS);
      try {
        await pool.end();
      } finally {
        clearTimeout(cut);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/** Spanner database ids are `[a-z][a-z0-9_-]{1,28}[a-z0-9]`. The registry
 *  name is user-chosen, so allow the identifier-safe superset, capped at
 *  Postgres's 63-byte limit. */
const SAFE_IDENT = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/;

export function assertSchemaName(name: string): string {
  if (!SAFE_IDENT.test(name)) {
    throw new SpannerBackendError(
      `Invalid database name "${name}" for the Postgres backend: expected 1-63 characters of [A-Za-z0-9_-].`,
      3
    );
  }
  return name;
}

/** The ONE identifier quoter: `cg-repo` → `"cg-repo"`. */
export function quoteIdent(name: string): string {
  return `"${assertSchemaName(name).replace(/"/g, '""')}"`;
}

/** search_path value for the libpq `options` startup parameter, where a
 *  backslash escapes the next character, spaces included. */
function searchPathValue(schema: string): string {
  return quoteIdent(schema).replace(/([\\ ])/g, '\\$1');
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const SOCKET_ERRORS = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
]);

/**
 * SQLSTATE / socket error → gRPC status code, for the upstream callers that
 * branch on `grpcCode` (5 and 6 above all). `undefined` = no meaningful
 * mapping. Unit-tested in __tests__/pg-client-pg.test.ts.
 */
export function pgErrorToGrpcCode(err: unknown): number | undefined {
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : undefined;
  if (code) {
    if (SOCKET_ERRORS.has(code)) return 14;
    switch (code) {
      case '3F000': // invalid_schema_name
      case '42P01': // undefined_table
        return 5;
      case '42P06': // duplicate_schema
      case '42P07': // duplicate_table
      case '23505': // unique_violation (insert of an existing key / racing CREATE SCHEMA)
        return 6;
      case '40001': // serialization_failure
      case '40P01': // deadlock_detected
        return 10;
      case '57014': // query_canceled (statement_timeout)
        return 4;
      case '28000': // invalid_authorization_specification
      case '28P01': // invalid_password
        return 16;
      case '42501': // insufficient_privilege
        return 7;
      case '53300': // too_many_connections
      case '57P01': // admin_shutdown
      case '57P02': // crash_shutdown
      case '57P03': // cannot_connect_now
        return 14;
    }
    if (code.startsWith('08')) return 14; // connection_exception class
  }
  const msg = driverMessage(err);
  if (READ_TIMEOUT.test(msg)) return 4;
  if (/timeout exceeded when trying to connect|Connection terminated|connect ECONNREFUSED|is not queryable/i.test(msg)) return 14;
  // No password supplied while the server asks for one (SCRAM/md5): the
  // driver fails before any SQLSTATE exists.
  if (NO_PASSWORD.test(msg)) return 16;
  return undefined;
}

/** The driver's client-side `query_timeout`. */
const READ_TIMEOUT = /^Query read timeout/;

const NO_PASSWORD = /client password must be a string|password authentication failed|no password (was )?supplied/i;

/** The driver's message. Node's dual-stack connect (`localhost` → ::1 and
 *  127.0.0.1) throws an AggregateError whose own message is empty: use its
 *  members' messages instead. */
function driverMessage(err: unknown): string {
  const own = err instanceof Error ? err.message : String(err ?? '');
  const parts = (err as { errors?: unknown })?.errors;
  if (own.trim() === '' && Array.isArray(parts) && parts.length > 0) {
    return parts.map((p) => (p instanceof Error ? p.message : String(p))).join('; ');
  }
  return own;
}

/** Advice carried IN the message: upstream callers (repos, explore, sync)
 *  print the message alone, framed as an outage. */
function adviceFor(grpcCode: number | undefined, msg: string): string {
  if (grpcCode === 16) {
    return NO_PASSWORD.test(msg) && /must be a string|no password/i.test(msg)
      ? 'PostgreSQL asked for a password, but none is set: set PGPASSWORD, or add a line for this host to ~/.pgpass (chmod 0600).'
      : `${msg}. Check the password in PGPASSWORD or ~/.pgpass (chmod 0600).`;
  }
  if (grpcCode === 14) return `${msg || 'connection failed'}. Is PostgreSQL running and reachable at that host and port?`;
  return msg;
}

/** Wrap a driver failure in the typed error the upstream layers classify. */
export function asPgBackendError(err: unknown): SpannerBackendError {
  if (err instanceof SpannerBackendError) return err;
  const grpcCode = pgErrorToGrpcCode(err);
  const raw = driverMessage(err);
  const sqlstate = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : undefined;
  const base = sqlstate && /^[0-9A-Z]{5}$/.test(sqlstate) ? `${raw} (SQLSTATE ${sqlstate})` : raw;
  const wrapped = new SpannerBackendError(adviceFor(grpcCode, base), grpcCode);
  // Upstream sites read `.code` as well as `.grpcCode` (RegistryStore.openOrCreate,
  // ensureRepo). Mirror the gRPC code there too.
  if (wrapped.grpcCode !== undefined) Object.assign(wrapped, { code: wrapped.grpcCode });
  if (sqlstate) Object.assign(wrapped, { sqlstate });
  // Lets the upstream hint/classifier hooks give Postgres advice, not gcloud/Omni advice.
  Object.assign(wrapped, { pgBackend: true });
  return wrapped;
}

/** True for failures worth retrying a whole transaction for. */
export function isPgRetryable(err: unknown): boolean {
  const code = (err as { code?: unknown; sqlstate?: unknown })?.sqlstate ?? (err as { code?: unknown })?.code;
  return code === '40001' || code === '40P01';
}

/**
 * Roll back after `err`. Returns true when the connection is unusable and
 * must be discarded. After a read timeout the query is still in flight, so a
 * ROLLBACK would only wait out a second timeout; closing the connection
 * rolls back instead.
 */
export async function rollbackAfter(client: PgPoolClient, err: unknown): Promise<boolean> {
  if (READ_TIMEOUT.test(driverMessage(err))) return true;
  try {
    await client.query('ROLLBACK');
    return false;
  } catch {
    return true;
  }
}

/**
 * Run `fn` inside one transaction on a dedicated pooled connection. Rolls
 * back on any throw, then rethrows the original error.
 */
export async function withPgTransaction<T>(
  pool: PgPool,
  fn: (client: PgPoolClient) => Promise<T>,
  isolation: 'READ COMMITTED' | 'SERIALIZABLE' = 'READ COMMITTED'
): Promise<T> {
  let client: PgPoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    throw asPgBackendError(err);
  }
  let broken = false;
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    broken = await rollbackAfter(client, err);
    throw err;
  } finally {
    client.release(broken);
  }
}
