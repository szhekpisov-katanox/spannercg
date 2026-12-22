/**
 * pg-client / pg-profile (pg-fork): error mapping, identifier quoting, URL
 * and credential rules, pgpass, TLS. The pure tests always run. The
 * `describePg` block needs SPANNERCG_PG_URL.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  asPgBackendError,
  pgErrorToGrpcCode,
  pgTimestampToIso,
  quoteIdent,
} from '../src/db/pg-client';
import { matchPgpass, parsePgUrl, resolvePgPassword, toPgConnectionConfig } from '../src/db/pg-profile';
import { PgStore } from '../src/db/pg-store';
import { SpannerBackendError } from '../src/errors';
import { describePg, PG_URL, pgGraphConfig, pgTestSchema } from './helpers/pg-test-env';

describe('pgErrorToGrpcCode: the mapping table', () => {
  const cases: Array<[string, number | undefined]> = [
    ['3F000', 5], ['42P01', 5],
    ['42P06', 6], ['42P07', 6], ['23505', 6],
    ['40001', 10], ['40P01', 10],
    ['57014', 4],
    ['28P01', 16], ['28000', 16],
    ['42501', 7],
    ['08006', 14], ['08001', 14], ['57P01', 14], ['57P03', 14], ['53300', 14],
    ['ECONNREFUSED', 14], ['ENOTFOUND', 14], ['ETIMEDOUT', 14], ['ECONNRESET', 14],
    ['22P02', undefined], ['XX000', undefined],
  ];
  for (const [code, grpc] of cases) {
    it(`${code} → ${grpc}`, () => {
      expect(pgErrorToGrpcCode(Object.assign(new Error('x'), { code }))).toBe(grpc);
    });
  }
  it('maps pool connect timeouts by message', () => {
    expect(pgErrorToGrpcCode(new Error('timeout exceeded when trying to connect'))).toBe(14);
    expect(pgErrorToGrpcCode(new Error('Connection terminated unexpectedly'))).toBe(14);
  });
  it('wraps into SpannerBackendError carrying grpcCode, code and sqlstate', () => {
    const e = asPgBackendError(Object.assign(new Error('relation "nodes" does not exist'), { code: '42P01' }));
    expect(e).toBeInstanceOf(SpannerBackendError);
    expect(e.grpcCode).toBe(5);
    expect((e as unknown as { code: number }).code).toBe(5);
    expect((e as unknown as { sqlstate: string }).sqlstate).toBe('42P01');
    expect(e.message).toContain('SQLSTATE 42P01');
    expect(asPgBackendError(e)).toBe(e);
  });
});

describe('quoteIdent', () => {
  it('quotes Spanner-style database ids verbatim', () => {
    expect(quoteIdent('cg-myrepo-1a2b3c4d')).toBe('"cg-myrepo-1a2b3c4d"');
    expect(quoteIdent('codegraph-registry')).toBe('"codegraph-registry"');
  });
  it('rejects anything outside [A-Za-z0-9_-]{1,63}', () => {
    for (const bad of ['', 'a"b', 'a b', 'x;drop', 'a'.repeat(64), 'é']) {
      expect(() => quoteIdent(bad), bad).toThrow(/Invalid database name/);
    }
  });
});

describe('pgTimestampToIso', () => {
  it('turns UTC text timestamps into Spanner-style RFC 3339', () => {
    expect(pgTimestampToIso('2026-12-21 10:00:00.123456+00')).toBe('2026-12-21T10:00:00.123456Z');
    expect(pgTimestampToIso('2026-12-21 10:00:00+00')).toBe('2026-12-21T10:00:00Z');
  });
});

describe('parsePgUrl', () => {
  it('normalizes a loopback URL and defaults sslmode to disable', () => {
    const p = parsePgUrl('postgresql://alice@LOCALHOST/spannercg');
    expect(p).toMatchObject({ host: 'localhost', port: 5432, database: 'spannercg', user: 'alice', sslmode: 'disable', loopback: true });
    expect(p.normalized).toBe('postgres://alice@localhost:5432/spannercg');
  });
  it('rejects a password in the authority, without echoing it', () => {
    let msg = '';
    try { parsePgUrl('postgres://u:s3cr3t@localhost/db'); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/contains a password/);
    expect(msg).toMatch(/PGPASSWORD|pgpass/);
    expect(msg).toMatch(/history/);
    expect(msg).not.toContain('s3cr3t');
  });
  it('rejects a password query parameter, without echoing it', () => {
    let msg = '';
    try { parsePgUrl('postgres://u@localhost/db?password=s3cr3t'); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/contains a password/);
    expect(msg).not.toContain('s3cr3t');
  });
  it.each(['postgress://u:s3cr3t@h/db', 'u:s3cr3t@h:5432/db', 'http://h/db?password=s3cr3t'])(
    'a wrong or missing scheme does not echo the value: %s', (url) => {
      let msg = '';
      try { parsePgUrl(url); } catch (e) { msg = (e as Error).message; }
      expect(msg).toMatch(/expected a postgres:\/\//);
      expect(msg).not.toContain('s3cr3t');
    });
  it('rejects non-postgres values and names the stale-env cause', () => {
    expect(() => parsePgUrl('localhost:15000')).toThrow(/SPANNERCG_SPANNER_ENDPOINT/);
  });
  it('requires a database and a known parameter set', () => {
    expect(() => parsePgUrl('postgres://localhost')).toThrow(/exactly one database/);
    expect(() => parsePgUrl('postgres://localhost/db?application_name=x')).toThrow(/Unsupported query parameter/);
    expect(() => parsePgUrl('postgres://localhost/db?sslmode=prefer')).toThrow(/Unsupported sslmode/);
  });
  it('requires TLS for non-loopback hosts and defaults them to verify-full', () => {
    expect(() => parsePgUrl('postgres://db.example.com/cg?sslmode=disable')).toThrow(/require TLS/);
    expect(parsePgUrl('postgres://db.example.com/cg').sslmode).toBe('verify-full');
    expect(parsePgUrl('postgres://db.example.com/cg?sslmode=require').normalized).toBe(
      'postgres://db.example.com:5432/cg?sslmode=require'
    );
  });
  it('sslmode=require verifies the certificate (documented choice)', () => {
    const cfg = toPgConnectionConfig('postgres://db.example.com/cg?sslmode=require');
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });
    expect(toPgConnectionConfig('postgres://localhost/cg').ssl).toBe(false);
  });
});

describe('pgpass', () => {
  const p = { host: 'localhost', port: 5432, database: 'cg', user: 'alice' };
  it('matches libpq rules: wildcards, escapes, first match wins', () => {
    const text = [
      '# comment',
      'otherhost:5432:*:alice:nope',
      'localhost:5432:cg:alice:pa\\:ss',
      '*:*:*:*:fallback',
    ].join('\n');
    expect(matchPgpass(text, p)).toBe('pa:ss');
    expect(matchPgpass('*:*:*:*:any', { ...p, user: 'bob' })).toBe('any');
    expect(matchPgpass('localhost:5433:*:*:x', p)).toBeUndefined();
  });
  it('PGPASSWORD wins; a group/world-readable file is ignored', () => {
    expect(resolvePgPassword(p, { PGPASSWORD: 'env' } as NodeJS.ProcessEnv)).toBe('env');
    if (process.platform === 'win32') return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgpass-'));
    const file = path.join(dir, 'pgpass');
    fs.writeFileSync(file, '*:*:*:*:fromfile\n', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    expect(resolvePgPassword(p, { PGPASSFILE: file } as NodeJS.ProcessEnv)).toBeUndefined();
    fs.chmodSync(file, 0o600);
    expect(resolvePgPassword(p, { PGPASSFILE: file } as NodeJS.ProcessEnv)).toBe('fromfile');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describePg('pg-client against a live server', () => {
  const saved = { PGPASSWORD: process.env.PGPASSWORD, PGPASSFILE: process.env.PGPASSFILE };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('an absent schema reads as NOT_FOUND (5)', async () => {
    const store = PgStore.open(pgGraphConfig(pgTestSchema('cg-absent')));
    try {
      await expect(store.getMetadata('schema_version')).rejects.toMatchObject({ grpcCode: 5 });
    } finally {
      await store.close();
    }
  });

  it('concurrent double-create: exactly one wins, the other gets ALREADY_EXISTS (6), the schema is whole', async () => {
    const db = pgTestSchema('cg-race');
    const results = await Promise.allSettled([PgStore.create(pgGraphConfig(db)), PgStore.create(pgGraphConfig(db))]);
    const won = results.filter((r) => r.status === 'fulfilled') as Array<PromiseFulfilledResult<PgStore>>;
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0]!.reason as SpannerBackendError).grpcCode).toBe(6);
    const store = won[0]!.value;
    try {
      expect(await store.getNodeAndEdgeCount()).toEqual({ nodes: 0, edges: 0 });
      expect(await store.getMetadata('anything')).toBeNull();
    } finally {
      await store.dropDatabase();
      await store.close();
    }
  });

  it('dropDatabase removes the schema; a second drop is NOT_FOUND (5)', async () => {
    const store = await PgStore.create(pgGraphConfig(pgTestSchema('cg-drop')));
    try {
      await store.dropDatabase();
      await expect(store.getMetadata('k')).rejects.toMatchObject({ grpcCode: 5 });
      await expect(store.dropDatabase()).rejects.toMatchObject({ grpcCode: 5 });
    } finally {
      await store.close();
    }
  });

  it('authenticates from a pgpass file when PGPASSWORD is unset', async () => {
    if (!process.env.PGPASSWORD) return; // the server needs no password: nothing to prove
    const parsed = parsePgUrl(PG_URL!);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgpass-live-'));
    const file = path.join(dir, 'pgpass');
    fs.writeFileSync(file, `*:${parsed.port}:*:*:${process.env.PGPASSWORD}\n`, { mode: 0o600 });
    process.env.PGPASSFILE = file;
    delete process.env.PGPASSWORD;
    const store = PgStore.open(pgGraphConfig(pgTestSchema('cg-pgpass')));
    try {
      // Reaching "schema absent" proves the login succeeded.
      await expect(store.getMetadata('k')).rejects.toMatchObject({ grpcCode: 5 });
    } finally {
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // And without any password source the login fails as UNAUTHENTICATED.
    process.env.PGPASSFILE = path.join(dir, 'missing');
    const bare = PgStore.open(pgGraphConfig(pgTestSchema('cg-nopass')));
    try {
      await expect(bare.getMetadata('k')).rejects.toBeInstanceOf(SpannerBackendError);
    } finally {
      await bare.close();
    }
  });

  it('sslmode=require never downgrades to plaintext (the test server has no TLS)', async () => {
    const parsed = parsePgUrl(PG_URL!);
    if (!parsed.loopback) return;
    const tls = PG_URL!.includes('?') ? `${PG_URL}&sslmode=require` : `${PG_URL}?sslmode=require`;
    const store = PgStore.open({ ...pgGraphConfig(pgTestSchema('cg-tls')), endpoint: tls });
    try {
      await expect(store.getMetadata('k')).rejects.toMatchObject({ message: expect.stringMatching(/SSL|TLS/i) });
    } finally {
      await store.close();
    }
  });
});
