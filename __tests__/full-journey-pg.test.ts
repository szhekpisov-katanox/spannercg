/**
 * CLEAN-ROOM FULL JOURNEY over PostgreSQL (pg-fork), the counterpart of
 * full-journey-omni.test.ts. It runs the real CLI (dist/) against a
 * throwaway login role whose password is distinctive, so the secret checks
 * mean something:
 *
 *   1. `setup --backend postgres`: a URL carrying the password is refused
 *      without echo and writes no config; the clean URL bootstraps the
 *      catalog schema and writes a password-free config.
 *   2. `census` → `index` from the machine config alone (no SPANNERCG_SPANNER_* env).
 *   3. `status` (text, --json, --html), `repos`, attached reader, RepoRouter explore.
 *   4. `sync` freshness through the already-open router.
 *   5. A stale `SPANNERCG_SPANNER_ENDPOINT` in the shell fails loudly instead
 *      of silently switching to Cloud Spanner.
 *   6. `drop-repo --yes` drops the schema; a same-name re-index has no ghosts.
 * Throughout, the password never appears in config.json, CLI output, the
 * HTML dashboard or the push-worker profile.
 *
 * Gated on SPANNERCG_PG_URL (a superuser-capable URL; its password comes
 * from PGPASSWORD).
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { globalConfigPath } from '../src/setup/global-config';
import { __clearAttachCachesForTests, resolveRegistryCoords } from '../src/db/attach-resolver';
import { writeRepoId, defaultSpannerDatabaseId } from '../src/db/spanner-config';
import { RepoRouter } from '../src/mcp/repo-router';
import { ToolHandler } from '../src/mcp/tools';
import { RegistryStore } from '../src/registry/registry-store';
import { serializePushWorkerProfile, toConnectionProfile } from '../src/db/connection-profile';
import { createPgPool, quoteIdent, type PgPool } from '../src/db/pg-client';
import { parsePgUrl, toPgConnectionConfig } from '../src/db/pg-profile';
import { describePg, PG_URL } from './helpers/pg-test-env';

const execFileAsync = promisify(execFile);
const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');

const uniq = `${process.pid % 100000}${Math.floor(Math.random() * 1000)}`;
const ROLE = `cg_journey_${uniq}`;
const SECRET = `Tr0ub4dor-${uniq}-${Math.random().toString(36).slice(2, 10)}`;
const REG_DB = `cg-pgreg-${uniq}`;
const REPO_ID = `acme/pg-journey-${uniq}`;

const ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_ENDPOINT', 'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_PROJECT',
  'SPANNERCG_SPANNER_DATABASE', 'SPANNERCG_REGISTRY_DATABASE', 'SPANNERCG_STORE_SOURCE',
  'XDG_CONFIG_HOME', 'APPDATA', 'PGPASSWORD', 'PGPASSFILE',
];

describePg('clean-room full journey (PostgreSQL): setup → census → index → status → sync → drop-repo → re-index', () => {
  let admin: PgPool;
  let url: string;
  let writerDir: string;
  let readerDir: string;
  let configHome: string;
  let router: RepoRouter | null = null;
  let tools: ToolHandler | null = null;
  const saved: Record<string, string | undefined> = {};
  const graphs: CodeGraph[] = [];
  const allOutput: string[] = [];

  function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ENV_KEYS) delete env[k];
    return {
      ...env,
      XDG_CONFIG_HOME: configHome,
      APPDATA: configHome,
      PGPASSWORD: SECRET,
      SPANNERCG_NO_WATCH: '1',
      SPANNERCG_NO_DAEMON: '1',
      SPANNERCG_TELEMETRY: '0',
      GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/spannercg-pg-no-adc.json',
      ...extra,
    };
  }

  async function runCli(args: string[], opts: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
    try {
      const p = execFileAsync(process.execPath, [CLI, ...args], {
        cwd: opts.cwd, timeout: opts.timeout ?? 120_000, env: opts.env ?? childEnv(), encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024,
      });
      p.child.stdin?.end();
      const { stdout, stderr } = await p;
      allOutput.push(stdout, stderr);
      return stdout + stderr;
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      allOutput.push(e.stdout ?? '', e.stderr ?? '');
      throw err;
    }
  }

  async function runCliFail(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
    try {
      await runCli(args, { ...opts, timeout: 60_000 });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      expect(e.code ?? 1).not.toBe(0);
      return (e.stdout ?? '') + (e.stderr ?? '');
    }
    throw new Error(`expected \`spannercg ${args.join(' ')}\` to fail`);
  }

  beforeAll(async () => {
    expect(fs.existsSync(CLI), 'run `npm run build` first').toBe(true);
    // Pin the admin password now: the journey swaps PGPASSWORD to the role's secret.
    const adminPw = process.env.PGPASSWORD;
    admin = createPgPool({ ...toPgConnectionConfig(PG_URL!), password: async () => adminPw }, 'public');
    await admin.query(`CREATE ROLE ${quoteIdent(ROLE)} LOGIN PASSWORD '${SECRET}'`);
    const db = parsePgUrl(PG_URL!).database;
    await admin.query(`GRANT CREATE ON DATABASE ${quoteIdent(db)} TO ${quoteIdent(ROLE)}`);
    const p = parsePgUrl(PG_URL!);
    url = `postgres://${ROLE}@${p.host.includes(':') ? `[${p.host}]` : p.host}:${p.port}/${p.database}`;

    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgj-xdg-'));
    process.env.XDG_CONFIG_HOME = configHome;
    process.env.APPDATA = configHome;
    process.env.PGPASSWORD = SECRET;
    __clearAttachCachesForTests();
    writerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgj-writer-'));
    readerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pgj-reader-'));
  }, 60_000);

  afterAll(async () => {
    router?.closeAll();
    for (const cg of graphs) {
      try { cg.close(); } catch { /* best-effort */ }
    }
    for (const schema of [REG_DB, defaultSpannerDatabaseId(REPO_ID)]) {
      await admin?.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`).catch(() => undefined);
    }
    if (admin) {
      const db = parsePgUrl(PG_URL!).database;
      await admin.query(`REVOKE CREATE ON DATABASE ${quoteIdent(db)} FROM ${quoteIdent(ROLE)}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${quoteIdent(ROLE)}`).catch(() => undefined);
      await admin.end();
    }
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const d of [writerDir, readerDir, configHome]) if (d) fs.rmSync(d, { recursive: true, force: true });
    // The password never surfaced in anything the CLI printed.
    expect(allOutput.join('\n')).not.toContain(SECRET);
  }, 60_000);

  it('1/6 — setup refuses a password in the URL, then bootstraps and writes a password-free config', async () => {
    const withPw = url.replace(`${ROLE}@`, `${ROLE}:${SECRET}@`);
    for (const bad of [withPw, `${url}?password=${SECRET}`]) {
      const out = await runCliFail(['setup', '--backend', 'postgres', '--url', bad, '--registry-db', REG_DB]);
      expect(out).toMatch(/password/i);
      expect(out).toMatch(/PGPASSWORD|pgpass/);
      expect(fs.existsSync(globalConfigPath())).toBe(false);
    }

    const out = await runCli(['setup', '--backend', 'postgres', '--url', url, '--registry-db', REG_DB], { timeout: 60_000 });
    expect(out).toContain(`catalog "${REG_DB}" is ready`);
    const onDisk = JSON.parse(fs.readFileSync(globalConfigPath(), 'utf-8')) as Record<string, unknown>;
    expect(onDisk).toEqual({ backend: 'postgres', endpoint: `${url}`.replace(/\/\/([^@]+)@([^/]+)\//, '//$1@$2/'), registryDatabase: REG_DB });
    expect(fs.readFileSync(globalConfigPath(), 'utf-8')).not.toContain(SECRET);

    // Idempotent re-run with no URL re-checks the saved profile.
    expect(await runCli(['setup', '--backend', 'postgres'], { timeout: 60_000 })).toContain('Already configured for PostgreSQL');
    __clearAttachCachesForTests();
  }, 120_000);

  it('2/6 — census + index from the machine config alone', async () => {
    fs.mkdirSync(path.join(writerDir, 'src', '__fixtures__'), { recursive: true });
    fs.writeFileSync(
      path.join(writerDir, 'src', 'billing.ts'),
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
        'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n'
    );
    fs.writeFileSync(path.join(writerDir, 'src', '__fixtures__', 'noise.ts'), 'export function fixtureNoiseSymbol(): number {\n  return 42;\n}\n');
    execFileSync('git', ['init', '-q'], { cwd: writerDir });
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture', '--no-verify'], { cwd: writerDir });

    await runCli(['census', writerDir, '--yes'], { timeout: 60_000 });
    writeRepoId(writerDir, REPO_ID);
    await runCli(['index', writerDir, '--store-source'], { timeout: 180_000 });

    // The push worker's profile carries the URL and never a password.
    const profile = serializePushWorkerProfile(toConnectionProfile({ backend: 'postgres', endpoint: url } as never));
    expect(JSON.parse(profile)).toEqual({ backend: 'postgres', endpoint: expect.stringContaining(ROLE), project: 'default', instance: 'default' });
    expect(profile).not.toContain(SECRET);
  }, 240_000);

  it('3/6 — status (text, json, html), repos, attached reader and RepoRouter explore', async () => {
    const label = `postgres @ ${parsePgUrl(url).host}:${parsePgUrl(url).port}/${parsePgUrl(url).database}`;
    const statusText = await runCli(['status'], { cwd: writerDir, timeout: 60_000 });
    expect(statusText).toContain(`Instance:  ${label}`);
    expect(statusText).toContain(REPO_ID);

    const { stdout: rawJson } = await execFileAsync(process.execPath, [CLI, 'status', '--json'], { cwd: writerDir, timeout: 60_000, env: childEnv(), encoding: 'utf-8' });
    allOutput.push(rawJson);
    const statusJson = JSON.parse(rawJson.trim().split('\n').pop()!) as { instance: { backend: string; project: string | null; edition: string | null } };
    expect(statusJson.instance).toMatchObject({ backend: 'postgres', project: null });
    expect(statusJson.instance.edition ?? null).toBeNull(); // never labelled OMNI

    const htmlFile = path.join(configHome, 'portal.html');
    await runCli(['status', '--html', htmlFile], { cwd: writerDir, timeout: 60_000 });
    const html = fs.readFileSync(htmlFile, 'utf8');
    expect(html).toContain(label);
    expect(html).toContain(REPO_ID);
    expect(html).not.toContain(SECRET);

    expect(await runCli(['repos'], { timeout: 60_000 })).toContain(REPO_ID);

    fs.writeFileSync(path.join(readerDir, 'spannercg.json'), JSON.stringify({ repoId: REPO_ID }));
    __clearAttachCachesForTests();
    const cg = await CodeGraph.openForQueries(readerDir);
    graphs.push(cg);
    expect((await cg.searchNodes('chargeCard')).some((h) => h.node.name === 'chargeCard')).toBe(true);
    expect((await cg.searchNodes('fixtureNoiseSymbol')).some((h) => h.node.name === 'fixtureNoiseSymbol')).toBe(false);

    const coords = resolveRegistryCoords();
    expect(coords).not.toBeNull();
    router = new RepoRouter(coords!, { resolveFreshnessTtlMs: 0 });
    expect(router.instanceLabel).toBe(label);
    tools = new ToolHandler(null);
    tools.setRepoRouter(router);
    const res = await tools.execute('spannercg_explore', { query: 'chargeCard', repo: REPO_ID });
    expect(res.isError).toBeFalsy();
    expect(res.content[0]?.text).toContain('chargeCard');
    expect(res.content[0]?.text).toContain('receiptFor');
  }, 180_000);

  it('4/6 — sync makes a new symbol visible through the already-open router', async () => {
    fs.writeFileSync(
      path.join(writerDir, 'src', 'billing.ts'),
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
        'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n' +
        'export function refundCard(txId: string): string {\n  return `refund:${txId}`;\n}\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'refund', '--no-verify'], { cwd: writerDir });
    await runCli(['sync', writerDir, '--store-source'], { timeout: 120_000 });
    const res = await tools!.execute('spannercg_explore', { query: 'refundCard', repo: REPO_ID });
    expect(res.isError).toBeFalsy();
    expect(res.content[0]?.text).toContain('refundCard');
  }, 150_000);

  it('5/6 — a stale SPANNERCG_SPANNER_ENDPOINT export fails loudly instead of switching backends', async () => {
    const out = await runCliFail(['status'], { cwd: writerDir, env: childEnv({ SPANNERCG_SPANNER_ENDPOINT: 'localhost:15000' }) });
    expect(out).toContain('selects backend "postgres"');
    expect(out).toContain('SPANNERCG_SPANNER_ENDPOINT');
    expect(out).toMatch(/stale export/);
  }, 60_000);

  it('6/6 — drop-repo --yes drops the schema; a same-name re-index has no ghost symbols', async () => {
    router?.closeAll();
    router = null;
    const graphSchema = defaultSpannerDatabaseId(REPO_ID);
    const dropOut = await runCli(['drop-repo', REPO_ID, writerDir, '--yes'], { timeout: 120_000 });
    expect(dropOut).toContain(REPO_ID);
    const left = await admin.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM pg_namespace WHERE nspname = $1', [graphSchema]);
    expect(left.rows[0]!.n).toBe(0);

    const reg = RegistryStore.open({ backend: 'postgres', instance: 'default', database: REG_DB, endpoint: url } as never);
    try {
      expect((await reg.listRepos()).find((r) => r.repo_id === REPO_ID)).toBeUndefined();
    } finally {
      await reg.close();
    }

    fs.writeFileSync(
      path.join(writerDir, 'src', 'billing.ts'),
      'export function chargeCard(amount: number): string {\n  return receiptFor(amount);\n}\n' +
        'export function receiptFor(amount: number): string {\n  return `receipt:${amount}`;\n}\n'
    );
    execFileSync('git', ['add', '-A'], { cwd: writerDir });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'unrefund', '--no-verify'], { cwd: writerDir });
    await runCli(['index', writerDir, '--store-source'], { timeout: 180_000 });

    __clearAttachCachesForTests();
    const cg = await CodeGraph.openForQueries(readerDir);
    graphs.push(cg);
    expect((await cg.searchNodes('refundCard')).some((h) => h.node.name === 'refundCard')).toBe(false);
    expect((await cg.searchNodes('chargeCard')).some((h) => h.node.name === 'chargeCard')).toBe(true);
  }, 300_000);
});
