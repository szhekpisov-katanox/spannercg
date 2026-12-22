/**
 * runPgSetup (pg-fork). The flow tests use a fake bootstrap and need no
 * database. One gated test bootstraps a real catalog schema.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { runPgSetup, type PgSetupDeps } from '../src/setup/pg-setup';
import * as path from 'path';
import { parsePgUrl } from '../src/db/pg-profile';
import { runOmniSetup, type OmniPrompter } from '../src/setup/omni';
import { PgRegistryStore } from '../src/registry/pg-registry-store';
import { describePg, PG_URL, pgTestSchema } from './helpers/pg-test-env';

function harness(over: Partial<PgSetupDeps> = {}) {
  const log: string[] = [];
  const writes: Array<{ profile: unknown; opts: unknown }> = [];
  const prompt: OmniPrompter = {
    intro: (m) => log.push(`intro:${m}`),
    outro: (m) => log.push(`outro:${m}`),
    info: (m) => log.push(`info:${m}`),
    error: (m) => log.push(`error:${m}`),
    text: async () => { throw new Error('unexpected prompt'); },
    confirm: async () => false,
    task: async (_s, work) => work(),
  };
  const deps: PgSetupDeps = {
    prompt,
    readConfig: () => ({}),
    writeProfile: (profile, opts) => { writes.push({ profile, opts }); return '/cfg/config.json'; },
    bootstrap: async () => ({ repoCount: 3 }),
    nonInteractive: true,
    ...over,
  };
  return { deps, log, writes };
}

describe('runPgSetup (no database)', () => {
  it('validates, bootstraps and writes a password-free profile', async () => {
    const seen: unknown[] = [];
    const { deps, log, writes } = harness({
      url: 'postgresql://me@localhost/graphs',
      registryDatabase: 'my-registry',
      bootstrap: async (c) => { seen.push(c); return { repoCount: 1 }; },
    });
    const r = await runPgSetup(deps);
    expect(r).toMatchObject({ status: 'complete', endpoint: 'postgres://me@localhost:5432/graphs', repoCount: 1 });
    expect(seen).toEqual([{ backend: 'postgres', instance: 'default', database: 'my-registry', endpoint: 'postgres://me@localhost:5432/graphs' }]);
    expect(writes).toEqual([{
      profile: { backend: 'postgres', endpoint: 'postgres://me@localhost:5432/graphs', project: 'default', instance: 'default' },
      opts: { registryDatabase: 'my-registry' },
    }]);
    expect(log.some((l) => l.includes('1 repository'))).toBe(true);
  });

  it.each([
    'postgres://me:hunter2@localhost/db',
    'postgres://me@localhost/db?password=hunter2',
  ])('rejects a URL carrying a password without echoing it: %s', async (url) => {
    const { deps, log, writes } = harness({ url });
    const r = await runPgSetup(deps);
    expect(r.status).toBe('invalid-url');
    expect(writes).toEqual([]);
    expect(JSON.stringify({ r, log })).not.toContain('hunter2');
  });

  it('saves a relative sslrootcert as an absolute path; leaves ~/ and absolute paths alone', async () => {
    const certOf = async (cert: string) => {
      const { deps, writes } = harness({ url: `postgres://me@db.example.com/g?sslrootcert=${cert}` });
      expect((await runPgSetup(deps)).status).toBe('complete');
      return parsePgUrl((writes[0]!.profile as { endpoint: string }).endpoint).sslrootcert;
    };
    expect(await certOf('certs/my%20ca.pem')).toBe(path.resolve('certs/my ca.pem'));
    expect(await certOf('~/ca.pem')).toBe('~/ca.pem');
    const abs = path.resolve('/etc/ssl/ca.pem');
    expect(await certOf(encodeURIComponent(abs))).toBe(abs);
  });

  it('switching to Omni ignores the saved Postgres URL', async () => {
    const { deps } = harness();
    const probed: string[] = [];
    const r = await runOmniSetup({
      prompt: deps.prompt,
      readConfig: () => ({ backend: 'postgres', endpoint: 'postgres://u@localhost:5432/db' }),
      writeProfile: () => '/cfg/config.json',
      checkHealth: async (endpoint) => { probed.push(endpoint); return { ok: true, status: 'SERVING', endpoint }; },
      bootstrapRegistry: async () => ({ repoCount: 0 }),
      nonInteractive: true,
    });
    expect(r.status).toBe('complete');
    expect(probed).toEqual(['localhost:15000']);
  });

  it('refuses a non-loopback host without TLS', async () => {
    const { deps } = harness({ url: 'postgres://me@db.example.com/db?sslmode=disable' });
    expect((await runPgSetup(deps)).status).toBe('invalid-url');
  });

  it('re-checks an existing postgres profile without asking; reports bootstrap failures with a hint', async () => {
    const ok = harness({ readConfig: () => ({ backend: 'postgres', endpoint: 'postgres://me@localhost:5432/db' } as never), nonInteractive: false });
    expect(await runPgSetup(ok.deps)).toMatchObject({ status: 'complete', endpoint: 'postgres://me@localhost:5432/db' });

    const bad = harness({
      url: 'postgres://me@localhost/db',
      bootstrap: async () => { throw Object.assign(new Error('password authentication failed'), { grpcCode: 16 }); },
    });
    expect((await runPgSetup(bad.deps)).status).toBe('bootstrap-failed');
    expect(bad.writes).toEqual([]);
    expect(bad.log.join('\n')).toMatch(/PGPASSWORD.*pgpass/s);
  });
});

describePg('runPgSetup (database)', () => {
  const schema = pgTestSchema('codegraph-reg-setup');
  afterAll(async () => {
    const s = PgRegistryStore.open({ backend: 'postgres', instance: 'default', database: schema, endpoint: PG_URL } as never);
    await s.dropDatabase().catch(() => undefined);
    await s.close();
  });

  it('bootstraps the catalog schema idempotently', async () => {
    for (let i = 0; i < 2; i++) {
      const { deps } = harness({ url: PG_URL, registryDatabase: schema, bootstrap: undefined });
      expect(await runPgSetup(deps)).toMatchObject({ status: 'complete', repoCount: 0 });
    }
  });
});
