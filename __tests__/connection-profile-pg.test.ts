/**
 * The pg-fork hooks in upstream files, without a database. Each hook gets
 * its postgres branch AND its fall-through (cloud / omni behave exactly as
 * before). CI's coverage gate measures connection-profile.ts, so this suite
 * is never gated.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  formatSpannerBackendLabel,
  fromConnectionProfile,
  isOmniConfig,
  parsePushWorkerProfile,
  resolveConnectionProfile,
  serializePushWorkerProfile,
  toConnectionProfile,
} from '../src/db/connection-profile';
import { globalConfigPath, readGlobalConfig, resolveGlobalDefault, writeConnectionProfile } from '../src/setup/global-config';
import { authErrorHint, classifySpannerError } from '../src/db/spanner-preflight';
import { asPgBackendError } from '../src/db/pg-client';
import { SpannerStore } from '../src/db/spanner-store';
import { PgStore } from '../src/db/pg-store';
import { RegistryStore } from '../src/registry/registry-store';
import { PgRegistryStore } from '../src/registry/pg-registry-store';
import { RepoRouter } from '../src/mcp/repo-router';
import { buildPortalData } from '../src/portal/collect';
import { renderInstanceStatus } from '../src/portal/text-status';
import { renderPortal } from '../src/portal/render';

const URL_ = 'postgres://cg@localhost:5432/graphs';
const PG = { backend: 'postgres', endpoint: URL_, project: 'default', instance: 'default' } as const;

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgprof-'));
  env = { XDG_CONFIG_HOME: home, APPDATA: home };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
const writeFile = (obj: unknown) => {
  fs.mkdirSync(path.dirname(globalConfigPath(env)), { recursive: true });
  fs.writeFileSync(globalConfigPath(env), JSON.stringify(obj));
};

describe('connection-profile hooks', () => {
  it('toConnectionProfile: validates postgres; cloud and omni fall through unchanged', () => {
    expect(toConnectionProfile({ backend: 'postgres', endpoint: 'postgresql://cg@localhost/graphs' })).toEqual(PG);
    expect(() => toConnectionProfile({ backend: 'postgres' })).toThrow(/needs a connection URL/);
    expect(() => toConnectionProfile({ backend: 'postgres', endpoint: 'postgres://cg:pw@localhost/graphs' })).toThrow(/password/i);
    expect(() => toConnectionProfile({ backend: 'postgres', endpoint: URL_, instance: 'prod' })).toThrow(/fixed instance/);
    expect(() => toConnectionProfile({ backend: 'postgres', endpoint: URL_, gcpProjectId: 'p' })).toThrow(/fixed project/);
    expect(toConnectionProfile({ backend: 'cloud', instance: 'i', project: 'p' })).toEqual({ backend: 'cloud', instance: 'i', project: 'p' });
    expect(toConnectionProfile({ backend: 'omni', endpoint: 'localhost:15000' })).toMatchObject({ backend: 'omni' });
    expect(() => toConnectionProfile({ backend: 'sqlite' as never, instance: 'i' })).toThrow(/expected "cloud" or "omni"/);
  });

  it('fromConnectionProfile: postgres keeps its endpoint; cloud falls through', () => {
    expect(fromConnectionProfile(PG, 'cg-x')).toEqual({ backend: 'postgres', gcpProjectId: 'default', instance: 'default', database: 'cg-x', endpoint: URL_ });
    expect(fromConnectionProfile(PG)).not.toHaveProperty('database');
    expect(fromConnectionProfile({ backend: 'cloud', instance: 'i' }, 'd')).toEqual({ backend: 'cloud', instance: 'i', database: 'd' });
  });

  it('formatSpannerBackendLabel / isOmniConfig', () => {
    expect(formatSpannerBackendLabel(PG)).toBe('postgres @ localhost:5432/graphs');
    expect(formatSpannerBackendLabel({ backend: 'postgres', endpoint: 'nonsense' })).toBe('postgres @ (invalid URL)');
    expect(formatSpannerBackendLabel({ backend: 'cloud', instance: 'i' })).toBe('instance i');
    expect(isOmniConfig(PG)).toBe(false);
  });

  it('push-worker profile round-trips postgres; cloud still parses', () => {
    const raw = serializePushWorkerProfile(PG);
    expect(JSON.parse(raw)).toEqual(PG);
    expect(parsePushWorkerProfile(raw)).toEqual(PG);
    expect(() => parsePushWorkerProfile(JSON.stringify({ ...PG, endpoint: 'postgres://u:pw@h/db' }))).toThrow(/password/i);
    expect(parsePushWorkerProfile(JSON.stringify({ backend: 'cloud', instance: 'i' }))).toEqual({ backend: 'cloud', instance: 'i' });
    expect(() => parsePushWorkerProfile(JSON.stringify({ backend: 'x' }))).toThrow(/expected "cloud" or "omni"/);
  });
});

describe('resolveConnectionProfile hook', () => {
  it('all-from-env postgres, with the registry database selector', () => {
    expect(resolveConnectionProfile({ ...env, SPANNERCG_SPANNER_BACKEND: 'postgres', SPANNERCG_SPANNER_ENDPOINT: URL_, SPANNERCG_REGISTRY_DATABASE: 'reg' }))
      .toEqual({ profile: PG, source: 'env', registryDatabase: 'reg' });
    expect(() => resolveConnectionProfile({ ...env, SPANNERCG_SPANNER_BACKEND: 'postgres' })).toThrow(/requires SPANNERCG_SPANNER_ENDPOINT/);
  });

  it('all-from-file postgres; env registry database still selects', () => {
    writeFile({ backend: 'postgres', endpoint: URL_, registryDatabase: 'file-reg' });
    expect(resolveConnectionProfile(env)).toEqual({ profile: PG, source: 'file', registryDatabase: 'file-reg' });
    expect(resolveConnectionProfile({ ...env, SPANNERCG_REGISTRY_DATABASE: 'env-reg' })).toMatchObject({ registryDatabase: 'env-reg' });
  });

  it('a stale Layer-1 export next to a postgres file fails loudly', () => {
    writeFile({ backend: 'postgres', endpoint: URL_ });
    expect(() => resolveConnectionProfile({ ...env, SPANNERCG_SPANNER_ENDPOINT: 'localhost:15000' }))
      .toThrow(/selects backend "postgres".*SPANNERCG_SPANNER_ENDPOINT is set.*stale export/s);
  });

  it('falls through to upstream: explicit other backend, cloud file, removed vars, no config', () => {
    writeFile({ backend: 'postgres', endpoint: URL_ });
    expect(resolveConnectionProfile({ ...env, SPANNERCG_SPANNER_BACKEND: 'omni' })).toMatchObject({ profile: { backend: 'omni' }, source: 'env' });
    expect(() => resolveConnectionProfile({ ...env, SPANNERCG_REGISTRY_INSTANCE: 'x' })).toThrow(/has been removed/);
    writeFile({ backend: 'cloud', instance: 'i' });
    expect(resolveConnectionProfile(env)).toMatchObject({ profile: { backend: 'cloud', instance: 'i' }, source: 'file' });
    fs.rmSync(globalConfigPath(env));
    expect(resolveConnectionProfile(env)).toBeNull();
  });
});

describe('global-config hooks', () => {
  it('readGlobalConfig keeps backend postgres; unknown values still drop', () => {
    writeFile({ backend: 'postgres', endpoint: URL_ });
    expect(readGlobalConfig(env)).toMatchObject({ backend: 'postgres', endpoint: URL_ });
    writeFile({ backend: 'sqlite' });
    expect(readGlobalConfig(env).backend).toBeUndefined();
  });

  it('resolveGlobalDefault honours SPANNERCG_SPANNER_BACKEND=postgres', () => {
    expect(resolveGlobalDefault({ ...env, SPANNERCG_SPANNER_BACKEND: 'postgres', SPANNERCG_SPANNER_ENDPOINT: URL_ })).toMatchObject({ backend: 'postgres', endpoint: URL_ });
    expect(resolveGlobalDefault({ ...env, SPANNERCG_SPANNER_INSTANCE: 'i' }).backend).toBe('cloud');
  });

  it('writeConnectionProfile: cloud → postgres drops project/instance; → cloud drops the endpoint', () => {
    writeConnectionProfile({ backend: 'cloud', instance: 'i', project: 'p' }, { registryDatabase: 'r' }, env);
    writeConnectionProfile(PG, undefined, env);
    expect(JSON.parse(fs.readFileSync(globalConfigPath(env), 'utf8'))).toEqual({ backend: 'postgres', endpoint: URL_, registryDatabase: 'r' });
    writeConnectionProfile({ backend: 'cloud', instance: 'j' }, undefined, env);
    expect(JSON.parse(fs.readFileSync(globalConfigPath(env), 'utf8'))).toEqual({ backend: 'cloud', instance: 'j', registryDatabase: 'r' });
  });
});

describe('error guidance hooks', () => {
  const pgErr = (code: string, msg = 'boom') => asPgBackendError(Object.assign(new Error(msg), { code }));

  it('authErrorHint gives Postgres login advice, never gcloud, for Postgres errors', () => {
    expect(authErrorHint(pgErr('28P01', 'password authentication failed'))).toMatch(/PGPASSWORD.*pgpass/s);
    expect(authErrorHint(pgErr('28P01'))).not.toMatch(/gcloud/);
    expect(authErrorHint(pgErr('42P01'))).toBeNull();
    expect(authErrorHint(Object.assign(new Error('x'), { code: 16 }))).toMatch(/gcloud auth application-default login/);
  });

  it('classifySpannerError: Postgres wording for a postgres config; others unchanged', () => {
    const cfg = { backend: 'postgres' as const, instance: 'default', database: 'cg-x', endpoint: URL_ };
    expect(classifySpannerError(pgErr('28P01'), cfg)).toMatch(/PGPASSWORD/);
    expect(classifySpannerError(pgErr('42501'), cfg)).toMatch(/lacks a privilege/);
    expect(classifySpannerError(asPgBackendError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })), cfg)).toMatch(/Could not reach PostgreSQL/);
    expect(classifySpannerError(pgErr('57014'), cfg)).toMatch(/statement timeout/);
    expect(classifySpannerError(pgErr('3F000'), cfg)).toMatch(/Schema "cg-x" is missing/);
    expect(classifySpannerError(pgErr('XX000', 'odd'), cfg)).toMatch(/PostgreSQL error .*odd/);
    for (const code of ['28P01', '42501', '3F000']) expect(classifySpannerError(pgErr(code), cfg)).not.toMatch(/gcloud|Omni|roles\/spanner/);
    expect(classifySpannerError({ code: 5 }, { backend: 'cloud', instance: 'i' })).toMatch(/Spanner instance "i" was not found/);
  });
});

describe('Postgres error messages carry their own advice (upstream prints only the message)', () => {
  it('dual-stack connect AggregateError: never an empty message', () => {
    const agg = Object.assign(new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED ::1:5499'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5499'), { code: 'ECONNREFUSED' }),
    ], ''), { code: 'ECONNREFUSED' });
    const e = asPgBackendError(agg);
    expect(e.grpcCode).toBe(14);
    expect(e.message).toMatch(/ECONNREFUSED ::1:5499; connect ECONNREFUSED 127\.0\.0\.1:5499\. Is PostgreSQL running/);
  });

  it('no password configured → login guidance, code 16', () => {
    const e = asPgBackendError(new Error('SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string'));
    expect(e.grpcCode).toBe(16);
    expect(e.message).toMatch(/none is set: set PGPASSWORD.*~\/\.pgpass/);
    expect(authErrorHint(e)).toMatch(/PGPASSWORD/);
  });

  it('wrong password → the server text, its SQLSTATE, then the fix', () => {
    const e = asPgBackendError(Object.assign(new Error('password authentication failed for user "u"'), { code: '28P01' }));
    expect(e.message).toBe('password authentication failed for user "u" (SQLSTATE 28P01). Check the password in PGPASSWORD or ~/.pgpass (chmod 0600).');
  });

  it('other errors keep their text unchanged', () => {
    expect(asPgBackendError(Object.assign(new Error('relation "x" does not exist'), { code: '42P01' })).message)
      .toBe('relation "x" does not exist (SQLSTATE 42P01)');
  });
});

describe('store factory hooks route postgres to the Pg stores (lazy: no connection made)', () => {
  it('SpannerStore.open / RegistryStore.open', async () => {
    const g = SpannerStore.open({ backend: 'postgres', instance: 'default', database: 'cg-x', endpoint: URL_ });
    expect(g).toBeInstanceOf(PgStore);
    await g.close();
    const r = RegistryStore.open({ backend: 'postgres', instance: 'default', database: 'reg', endpoint: URL_ });
    expect(r).toBeInstanceOf(PgRegistryStore);
    await r.close();
  });
});

describe('display hooks: postgres renders like omni (endpoint label, no project), never as OMNI', () => {
  it('RepoRouter label, portal data, text status and HTML', async () => {
    const reg = { backend: 'postgres' as const, instance: 'default', database: 'reg', endpoint: URL_ };
    const router = new RepoRouter(reg);
    expect(router.instanceLabel).toBe('postgres @ localhost:5432/graphs');
    router.closeAll();

    const data = await buildPortalData({
      instance: { backend: 'postgres', endpoint: URL_, project: null, instance: 'default', registryDatabase: 'reg', edition: null },
      nowMs: Date.now(),
      listRepos: async () => [],
      listRecentJobs: async () => [],
      getJobEvents: async () => [],
      sampleGraph: async () => null,
    });
    expect(data.instance).toMatchObject({ backend: 'postgres', endpoint: URL_, project: null, edition: null });
    expect(renderInstanceStatus(data)).toContain('Instance:  postgres @ localhost:5432/graphs');
    const html = renderPortal(data);
    expect(html).toContain('postgres @ localhost:5432/graphs');
    expect(html).not.toContain('OMNI');
    expect(html).toContain('served from PostgreSQL');
    expect(html).not.toContain('Cloud Spanner');
  });
});
