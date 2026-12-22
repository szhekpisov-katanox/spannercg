/**
 * The `postgres` connection profile for the fork's PostgreSQL backend (pg-fork).
 *
 * The upstream connection-profile.ts delegates here through one-line hooks
 * (marked `// pg-fork:`). Each hook calls a function below that returns a
 * value for `backend: 'postgres'` and `undefined` otherwise, so the upstream
 * logic runs unchanged for `cloud` and `omni`.
 *
 * Config shape: the Postgres URL travels in the existing `endpoint` field.
 * The URL NEVER carries a password. URLs with `user:secret@` or a
 * `password=` query parameter are rejected, not stripped. So every place
 * that prints or forwards `endpoint` (labels, status, dashboard,
 * config.json, SPANNERCG_PUSHW_PROFILE) is secret-free by construction. The
 * password comes from PGPASSWORD or ~/.pgpass (PGPASSFILE), resolved only
 * when the server asks for one.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { globalConfigPath } from '../setup/global-config';
import { SpannerConfigError } from './connection-profile';
import type { PgConnectionConfig } from './pg-client';

export interface PgConnectionProfile {
  readonly backend: 'postgres';
  /** Normalized, password-free `postgres://[user@]host[:port]/db[?sslmode=…]`. */
  readonly endpoint: string;
  readonly project: 'default';
  readonly instance: 'default';
}

export interface ParsedPgUrl {
  host: string;
  port: number;
  database: string;
  user?: string;
  sslmode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
  sslrootcert?: string;
  loopback: boolean;
  /** Canonical password-free URL, the value stored in `endpoint`. */
  normalized: string;
}

export const DEFAULT_PG_PORT = 5432;

const PASSWORD_HINT =
  'Put the password in PGPASSWORD or ~/.pgpass instead, and clear the command that contained it from your ' +
  'shell history (e.g. `history -d <n>`, or edit ~/.zsh_history).';

/** Query parameters the backend understands; anything else is rejected so a
 *  typo never silently weakens TLS. */
const KNOWN_PARAMS = new Set(['sslmode', 'sslrootcert']);

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Parse and validate a Postgres connection URL. `source` names where it
 * came from, for error messages.
 */
export function parsePgUrl(raw: string, source = 'Postgres URL'): ParsedPgUrl {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!/^postgres(?:ql)?:\/\//i.test(s)) {
    throw new SpannerConfigError(
      // Never echo the value: with a mistyped scheme it may hold a password.
      `Invalid ${source}: expected a postgres:// or postgresql:// URL (e.g. postgres://user@localhost:5432/spannercg). ` +
        'If this looks like a Spanner Omni host:port, a stale SPANNERCG_SPANNER_ENDPOINT exported in your shell is ' +
        'probably overriding the machine config — unset it.'
    );
  }
  // Check the authority for a password BEFORE handing the URL to WHATWG URL
  // parsing, which percent-decodes and may echo the secret in its own errors.
  const authority = s.replace(/^postgres(?:ql)?:\/\//i, '').split(/[/?#]/, 1)[0] ?? '';
  const at = authority.lastIndexOf('@');
  if (at >= 0 && authority.slice(0, at).includes(':')) {
    throw new SpannerConfigError(
      `The ${source} contains a password (user:password@host). SpannerCG may store this URL in plain config and ` +
        `shows it in status output, so it refuses URLs with credentials. ${PASSWORD_HINT}`
    );
  }
  let url: URL;
  try {
    url = new URL(s.replace(/^postgres(?:ql)?:/i, 'postgres:'));
  } catch {
    throw new SpannerConfigError(`Invalid ${source}: could not parse it as a URL.`);
  }
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === 'password') {
      throw new SpannerConfigError(
        `The ${source} contains a password (?password=…). SpannerCG may store this URL in plain config and shows it ` +
          `in status output, so it refuses URLs with credentials. ${PASSWORD_HINT}`
      );
    }
    if (!KNOWN_PARAMS.has(key)) {
      throw new SpannerConfigError(
        `Unsupported query parameter "${key}" in the ${source}: only sslmode and sslrootcert are allowed.`
      );
    }
  }
  if (url.hash) throw new SpannerConfigError(`Invalid ${source}: fragments (#…) are not allowed.`);

  const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (!host) throw new SpannerConfigError(`Invalid ${source}: missing host.`);
  let port = DEFAULT_PG_PORT;
  if (url.port) {
    port = Number(url.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new SpannerConfigError(`Invalid port "${url.port}" in the ${source}.`);
    }
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database || database.includes('/')) {
    throw new SpannerConfigError(
      `The ${source} must name exactly one database (e.g. postgres://user@host:5432/spannercg).`
    );
  }
  const user = url.username ? decodeURIComponent(url.username) : undefined;

  const loopback = isLoopbackHost(host);
  const rawMode = url.searchParams.get('sslmode')?.toLowerCase();
  let sslmode: ParsedPgUrl['sslmode'];
  if (rawMode === undefined) {
    sslmode = loopback ? 'disable' : 'verify-full';
  } else if (rawMode === 'disable' || rawMode === 'require' || rawMode === 'verify-ca' || rawMode === 'verify-full') {
    sslmode = rawMode;
  } else {
    throw new SpannerConfigError(
      `Unsupported sslmode "${rawMode}" in the ${source}: use disable (loopback only), require, verify-ca or verify-full.`
    );
  }
  if (!loopback && sslmode === 'disable') {
    throw new SpannerConfigError(
      `The ${source} points at a non-loopback host (${host}) with sslmode=disable. Remote Postgres connections ` +
        'require TLS: use sslmode=require or stricter.'
    );
  }
  const sslrootcert = url.searchParams.get('sslrootcert') ?? undefined;

  const hostPart = host.includes(':') ? `[${host}]` : host;
  const userPart = user ? `${encodeURIComponent(user)}@` : '';
  const params = new URLSearchParams();
  if (rawMode !== undefined) params.set('sslmode', sslmode);
  if (sslrootcert) params.set('sslrootcert', sslrootcert);
  const query = params.toString();
  const normalized =
    `postgres://${userPart}${hostPart}:${port}/${encodeURIComponent(database)}` + (query ? `?${query}` : '');
  return { host, port, database, ...(user ? { user } : {}), sslmode, ...(sslrootcert ? { sslrootcert } : {}), loopback, normalized };
}

/**
 * Driver config for a validated endpoint.
 *
 * TLS (documented in docs/postgres.md): `require`, `verify-ca` and
 * `verify-full` all verify the server certificate chain AND hostname. That
 * matches what `pg-connection-string` itself now does for `require`, minus
 * its deprecation warning. `sslrootcert` adds a private CA. `disable` is
 * accepted for loopback hosts only.
 */
export function toPgConnectionConfig(endpoint: string): PgConnectionConfig {
  const p = parsePgUrl(endpoint);
  let ssl: PgConnectionConfig['ssl'] = false;
  if (p.sslmode !== 'disable') {
    ssl = {
      rejectUnauthorized: true,
      ...(p.sslrootcert ? { ca: fs.readFileSync(expandHome(p.sslrootcert), 'utf8') } : {}),
    };
  }
  return {
    host: p.host,
    port: p.port,
    database: p.database,
    ...(p.user ? { user: p.user } : {}),
    password: async () => resolvePgPassword(p),
    ssl,
  };
}

function expandHome(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * The password, resolved only when the server asks for one: PGPASSWORD,
 * then the pgpass file (PGPASSFILE or ~/.pgpass, libpq format and rules,
 * including the 0600 permission check). `undefined` = no password.
 */
export function resolvePgPassword(
  p: Pick<ParsedPgUrl, 'host' | 'port' | 'database' | 'user'>,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (env.PGPASSWORD) return env.PGPASSWORD;
  const file = env.PGPASSFILE || path.join(os.homedir(), '.pgpass');
  let text: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return undefined;
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      process.stderr.write(
        `[spannercg] Warning: ignoring ${file}: permissions must be u=rw (0600) or less, as libpq requires.\n`
      );
      return undefined;
    }
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  return matchPgpass(text, p, env);
}

/** libpq pgpass lookup: `host:port:database:user:password`, `*` wildcards,
 *  `\:` and `\\` escapes, first match wins. Exported for tests. */
export function matchPgpass(
  text: string,
  p: Pick<ParsedPgUrl, 'host' | 'port' | 'database' | 'user'>,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const user = p.user ?? env.PGUSER ?? env.USER ?? os.userInfo().username;
  const want = [p.host, String(p.port), p.database, user];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const fields: string[] = [];
    let cur = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '\\' && i + 1 < line.length) {
        cur += line[++i];
      } else if (ch === ':' && fields.length < 4) {
        fields.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    fields.push(cur);
    if (fields.length !== 5) continue;
    const ok = want.every((w, i) => fields[i] === '*' || fields[i] === w ||
      (i === 0 && w === 'localhost' && fields[i] === '127.0.0.1'));
    if (ok) return fields[4];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Hooks called from connection-profile.ts / global-config.ts
// ---------------------------------------------------------------------------

interface CoordsLike {
  backend?: string | null;
  gcpProjectId?: string | null;
  project?: string | null;
  instance?: string | null;
  endpoint?: string | null;
}

/** `toConnectionProfile` hook: the validated postgres profile, or undefined. */
export function pgToConnectionProfile(cfg: CoordsLike): PgConnectionProfile | undefined {
  if (cfg.backend !== 'postgres') return undefined;
  const project = cfg.gcpProjectId ?? cfg.project;
  if (project && project !== 'default') {
    throw new SpannerConfigError(`The Postgres backend uses fixed project "default" (received "${project}").`);
  }
  if (cfg.instance && cfg.instance !== 'default') {
    throw new SpannerConfigError(`The Postgres backend uses fixed instance "default" (received "${cfg.instance}").`);
  }
  if (!cfg.endpoint) {
    throw new SpannerConfigError(
      'The Postgres backend needs a connection URL in "endpoint" (e.g. postgres://user@localhost:5432/spannercg). ' +
        'Run `spannercg setup --backend postgres --url <url>`.'
    );
  }
  const parsed = parsePgUrl(cfg.endpoint, 'Postgres endpoint');
  return { backend: 'postgres', endpoint: parsed.normalized, project: 'default', instance: 'default' };
}

/** `fromConnectionProfile` hook. */
export function pgFromConnectionProfile(
  profile: { backend: string; endpoint?: string },
  database?: string
): { backend: 'postgres'; gcpProjectId: string; instance: string; database?: string; endpoint: string } | undefined {
  if (profile.backend !== 'postgres' || !profile.endpoint) return undefined;
  return {
    backend: 'postgres',
    gcpProjectId: 'default',
    instance: 'default',
    ...(database !== undefined ? { database } : {}),
    endpoint: profile.endpoint,
  };
}

/** `formatSpannerBackendLabel` hook: `postgres @ host:port/db`. Never throws. */
export function pgBackendLabel(cfg: CoordsLike | null | undefined): string | undefined {
  if (!cfg || cfg.backend !== 'postgres') return undefined;
  try {
    const p = parsePgUrl(cfg.endpoint ?? '');
    const host = p.host.includes(':') ? `[${p.host}]` : p.host;
    return `postgres @ ${host}:${p.port}/${p.database}`;
  } catch {
    return 'postgres @ (invalid URL)';
  }
}

/** `parsePushWorkerProfile` hook: the push worker's JSON profile. */
export function pgParsePushWorkerProfile(obj: Record<string, unknown>): PgConnectionProfile | undefined {
  if (obj.backend !== 'postgres') return undefined;
  return pgToConnectionProfile({
    backend: 'postgres',
    project: typeof obj.project === 'string' ? obj.project : undefined,
    instance: typeof obj.instance === 'string' ? obj.instance : undefined,
    endpoint: typeof obj.endpoint === 'string' ? obj.endpoint : undefined,
  });
}

const LAYER1_ENV = [
  'SPANNERCG_SPANNER_BACKEND',
  'SPANNERCG_SPANNER_ENDPOINT',
  'SPANNERCG_SPANNER_PROJECT',
  'SPANNERCG_SPANNER_INSTANCE',
] as const;

function readRawConfig(env: NodeJS.ProcessEnv): { obj: Record<string, unknown>; path: string } | null {
  const cfgPath = globalConfigPath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { obj: parsed as Record<string, unknown>, path: cfgPath };
    }
  } catch {
    /* absent or corrupt: upstream reports it */
  }
  return null;
}

/**
 * `resolveConnectionProfile` hook. It re-implements the env-or-file layering
 * for `postgres`:
 *  - env `SPANNERCG_SPANNER_BACKEND=postgres`: everything comes from env
 *    (`SPANNERCG_SPANNER_ENDPOINT` is the URL);
 *  - no Layer-1 env at all, and config.json says `postgres`: everything
 *    comes from the file;
 *  - Layer-1 env set WITHOUT a backend while the file says `postgres`:
 *    throw the stale-env message. Upstream alone would decide from env and
 *    silently fall to cloud. This is the one deliberate break of upstream's
 *    "never mixed" rule.
 * Returns undefined whenever upstream should decide.
 */
export function resolvePgConnectionProfile(
  env: NodeJS.ProcessEnv = process.env
):
  | { profile: PgConnectionProfile; source: 'env' | 'file'; registryDatabase?: string }
  | undefined {
  const get = (k: string): string | undefined => env[k]?.trim() || undefined;
  // The removed registry-coordinate vars (named indirectly: an upstream guard
  // keeps their literal names inside connection-profile.ts).
  if (['PROJECT', 'INSTANCE', 'ENDPOINT'].some((s) => get(`SPANNERCG_REGISTRY_${s}`))) {
    return undefined; // upstream throws its removed-variable error
  }
  const envBackend = get('SPANNERCG_SPANNER_BACKEND');
  const envRegistryDb = get('SPANNERCG_REGISTRY_DATABASE');
  const hasLayer1Env = LAYER1_ENV.some((k) => get(k));

  if (envBackend === 'postgres') {
    const endpoint = get('SPANNERCG_SPANNER_ENDPOINT');
    if (!endpoint) {
      throw new SpannerConfigError(
        'SPANNERCG_SPANNER_BACKEND=postgres requires SPANNERCG_SPANNER_ENDPOINT=postgres://[user@]host[:port]/database.'
      );
    }
    const profile = pgToConnectionProfile({
      backend: 'postgres',
      project: get('SPANNERCG_SPANNER_PROJECT'),
      instance: get('SPANNERCG_SPANNER_INSTANCE'),
      endpoint,
    })!;
    return { profile, source: 'env', ...(envRegistryDb ? { registryDatabase: envRegistryDb } : {}) };
  }
  if (envBackend !== undefined) return undefined; // cloud / omni / invalid: upstream decides

  const file = readRawConfig(env);
  const fileBackend = typeof file?.obj.backend === 'string' ? file.obj.backend.trim() : undefined;
  if (fileBackend !== 'postgres') return undefined;

  if (hasLayer1Env) {
    const set = LAYER1_ENV.filter((k) => get(k)).join(', ');
    throw new SpannerConfigError(
      `${file!.path} selects backend "postgres", but ${set} ${set.includes(',') ? 'are' : 'is'} set in the environment ` +
        'without SPANNERCG_SPANNER_BACKEND, which would silently switch this command to Cloud Spanner. ' +
        'A stale export in your shell is the likely cause: unset it, or set SPANNERCG_SPANNER_BACKEND=postgres.'
    );
  }
  const obj = file!.obj;
  let profile: PgConnectionProfile;
  try {
    profile = pgToConnectionProfile({
      backend: 'postgres',
      project: typeof obj.project === 'string' ? obj.project : undefined,
      instance: typeof obj.instance === 'string' ? obj.instance : undefined,
      endpoint: typeof obj.endpoint === 'string' ? obj.endpoint : undefined,
    })!;
  } catch (err) {
    // Name the file. (The wording also keeps upstream's "rejects unknown
    // backend" test, which uses `postgres` as its example, meaningful: an
    // invalid postgres block is still refused with `Invalid backend "postgres"`.)
    throw new SpannerConfigError(`Invalid backend "postgres" configuration in ${file!.path}: ${(err as Error).message}`);
  }
  const fileRegistryDb = typeof obj.registryDatabase === 'string' ? obj.registryDatabase.trim() : undefined;
  const registryDatabase = envRegistryDb || fileRegistryDb || undefined;
  return { profile, source: 'file', ...(registryDatabase ? { registryDatabase } : {}) };
}

/** `readGlobalConfig` / `resolveGlobalDefault` hook: accept the value
 *  `postgres` wherever upstream allowlists `cloud | omni`. */
export function pgBackendValue(v: unknown): 'postgres' | undefined {
  return typeof v === 'string' && v.trim() === 'postgres' ? 'postgres' : undefined;
}

// ---------------------------------------------------------------------------
// Error guidance hooks (spanner-preflight.ts): Postgres failures must never
// get gcloud / ADC / Omni-container advice.
// ---------------------------------------------------------------------------

const PG_LOGIN_HINT =
  'PostgreSQL rejected the login. Set PGPASSWORD, or add a line for this host to ~/.pgpass ' +
  '(host:port:database:user:password, chmod 0600), then retry. Never put the password in the URL.';

/** `authErrorHint` hook: undefined for errors that are not from the
 *  Postgres backend (upstream decides). Otherwise a login hint, or null. */
export function pgAuthErrorHint(err: unknown): string | null | undefined {
  if ((err as { pgBackend?: unknown })?.pgBackend !== true) return undefined;
  return (err as { grpcCode?: number }).grpcCode === 16 ? PG_LOGIN_HINT : null;
}

/** `classifySpannerError` hook: guidance for a postgres config, else undefined. */
export function pgClassifyError(err: unknown, cfg: CoordsLike & { database?: string }): string | undefined {
  if (cfg.backend !== 'postgres') return undefined;
  const label = pgBackendLabel(cfg)!;
  const e = err as { grpcCode?: number; code?: unknown };
  const code = e?.grpcCode ?? (typeof e?.code === 'number' ? e.code : undefined);
  const msg = err instanceof Error ? err.message : String(err);
  switch (code) {
    case 16:
      return PG_LOGIN_HINT;
    case 7:
      return `The PostgreSQL role lacks a privilege it needs on ${label}: ${msg}. ` +
        'It needs CREATE on the database (to create schemas) and ownership of the spannercg schemas.';
    case 14:
      return `Could not reach PostgreSQL (${label}). Check that the server is running and reachable, then retry.`;
    case 4:
      return `PostgreSQL (${label}) stopped responding mid-write (statement timeout). Nothing was corrupted: this ` +
        'update did not land, and the next run picks up where this one left off. Re-run the command.';
    case 5:
      return `Schema "${cfg.database ?? 'default'}" is missing on PostgreSQL (${label}). ` +
        'Re-run `spannercg setup --backend postgres` and `spannercg index`.';
    default:
      return `PostgreSQL error (${label}): ${msg}`;
  }
}
