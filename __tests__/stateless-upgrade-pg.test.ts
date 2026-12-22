/**
 * `sync --no-local-state` must keep the remote rows of files it did not load
 * (pg-fork).
 *
 * The push fingerprint includes the package version, but hydration only loads
 * files whose CONTENT changed. After an upgrade the push therefore sees every
 * file as changed while the scratch database holds rows for only a few. An
 * unchanged file must keep its remote rows. The same-version run is the
 * control: it shows that the fixture is sound. Taking over a crashed run is the
 * second way to reach unloaded files: it re-pushes everything that run planned.
 *
 * The older version is simulated by rewriting the stored version (graph) and
 * receipts (registry) to what an older package would have written.
 *
 * Gated on SPANNERCG_PG_URL; needs `npm run build` (spawns dist/).
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { computeFingerprint } from '../src/db/spanner-push';
import { writeRepoId, defaultSpannerDatabaseId } from '../src/db/spanner-config';
import { createPgPool, quoteIdent, type PgPool } from '../src/db/pg-client';
import { toPgConnectionConfig } from '../src/db/pg-profile';
import { describePg, PG_URL, pgTestSchema } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const OLD_VERSION = '0.0.0-old';

// ---- minimal proto3 writer (same as registry-data-plane-omni.test.ts) ----
function varint(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
function field(num: number, wt: number): number[] { return varint((num << 3) | wt); }
function lenDelim(num: number, payload: number[]): number[] { return [...field(num, 2), ...varint(payload.length), ...payload]; }
function str(num: number, s: string): number[] { return lenDelim(num, [...Buffer.from(s, 'utf8')]); }
function vint(num: number, n: number): number[] { return [...field(num, 0), ...varint(n)]; }
function occ(line: number, symbol: string, roles = 0): number[] {
  return lenDelim(2, [...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
function doc(relPath: string, parts: number[][]): number[] { return lenDelim(2, [...str(1, relPath), ...parts.flat()]); }

const GREET = 'scip-x npm t 1 `a.ts`/greet().';
const HELLO = 'scip-x npm t 1 `b.ts`/hello().';
const LONELY = 'scip-x npm t 1 `c.ts`/lonely().';
const EXTERNAL = 'scip-x npm dep 1 `dep`/external().';

describePg('stateless sync keeps unloaded files (PostgreSQL)', () => {
  let admin: PgPool;
  let configHome: string;
  const registry = pgTestSchema('cg-sureg');
  const graphSchemas: string[] = [];
  const dirs: string[] = [];

  function runCli(args: string[]): void {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith('SPANNERCG_')) env[k] = v;
    }
    execFileSync(process.execPath, [CLI, ...args], {
      env: { ...env, XDG_CONFIG_HOME: configHome, APPDATA: configHome, SPANNERCG_TELEMETRY: '0', SPANNERCG_NO_WATCH: '1', SPANNERCG_NO_DAEMON: '1' },
      stdio: 'pipe',
      timeout: 120_000,
    });
  }

  beforeAll(() => {
    expect(fs.existsSync(CLI), 'run `npm run build` first').toBe(true);
    admin = createPgPool(toPgConnectionConfig(PG_URL!), 'public');
    configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-su-xdg-'));
    fs.mkdirSync(path.join(configHome, 'spannercg'), { recursive: true });
    fs.writeFileSync(
      path.join(configHome, 'spannercg', 'config.json'),
      JSON.stringify({ backend: 'postgres', endpoint: PG_URL, registryDatabase: registry })
    );
  });

  afterAll(async () => {
    for (const s of [registry, ...graphSchemas]) {
      await admin?.query(`DROP SCHEMA IF EXISTS ${quoteIdent(s)} CASCADE`).catch(() => undefined);
    }
    await admin?.end();
    for (const d of [configHome, ...dirs]) if (d) fs.rmSync(d, { recursive: true, force: true });
  });

  /** Remote rows of the files that the test never edits. */
  async function unchangedRows(graph: string, repoId: string) {
    const g = quoteIdent(graph);
    const r = quoteIdent(registry);
    const names = async (sql: string, params: unknown[] = []) =>
      (await admin.query<{ v: string }>(sql, params)).rows.map((row) => row.v).sort();
    return {
      nodes: await names(`SELECT file_path || ':' || name AS v FROM ${g}.nodes WHERE file_path IN ('a.ts', 'b.ts') AND kind = 'function'`),
      calls: await names(
        `SELECT s.name || '->' || t.name AS v FROM ${g}.edges e
         JOIN ${g}.nodes s ON s.id = e.id JOIN ${g}.nodes t ON t.id = e.target
         WHERE e.kind = 'calls' AND s.file_path IN ('a.ts', 'b.ts')`),
      defs: await names(`SELECT file_path || ':' || symbol_full AS v FROM ${r}.symbol_defs WHERE repo_id = $1 AND file_path IN ('a.ts', 'b.ts')`, [repoId]),
      refs: await names(`SELECT file_path || ':' || symbol_norm AS v FROM ${r}.symbol_refs WHERE repo_id = $1 AND file_path IN ('a.ts', 'b.ts')`, [repoId]),
    };
  }

  /** Make the remote look as if an older package version had written it. */
  async function ageRemote(graph: string, repoId: string): Promise<void> {
    const g = quoteIdent(graph);
    await admin.query(`UPDATE ${g}.files SET extractor_version = $1`, [OLD_VERSION]);
    const files = await admin.query<{ path: string; content_hash: string; scip_doc_hash: string | null }>(
      `SELECT path, content_hash, scip_doc_hash FROM ${g}.files`);
    for (const f of files.rows) {
      await admin.query(
        `UPDATE ${quoteIdent(registry)}.registry_files SET fingerprint = $1 WHERE repo_id = $2 AND file_path = $3`,
        [computeFingerprint(f.content_hash, OLD_VERSION, f.scip_doc_hash ?? undefined), repoId, f.path]);
    }
  }

  /** Leave a dead job behind that had planned to push a.ts and b.ts. */
  async function crashedJob(_graph: string, repoId: string): Promise<void> {
    const r = quoteIdent(registry);
    await admin.query(
      `INSERT INTO ${r}.index_jobs (repo_id, job_id, epoch, kind, target_sha, state, heartbeat_at, created_at)
       SELECT repo_id, 'dead', writer_epoch, 'index', '', 'PUSH_GRAPH', now() - interval '1 day', now() - interval '1 day'
       FROM ${r}.repos WHERE repo_id = $1`, [repoId]);
    await admin.query(`INSERT INTO ${r}.job_planned_files (repo_id, job_id, seq, file_path) VALUES ($1, 'dead', 1, 'a.ts'), ($1, 'dead', 2, 'b.ts')`, [repoId]);
    await admin.query(`UPDATE ${r}.repos SET active_job_id = 'dead' WHERE repo_id = $1`, [repoId]);
  }

  /** Index a.ts, b.ts and c.ts, prepare the remote, then edit only c.ts and
   *  sync without local state. */
  async function syncAfterEdit(name: string, prepare?: (graph: string, repoId: string) => Promise<void>) {
    const repoId = `acme/${pgTestSchema(name)}`;
    const graph = defaultSpannerDatabaseId(repoId);
    graphSchemas.push(graph);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-su-repo-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-su-scip-'));
    dirs.push(dir, out);
    fs.writeFileSync(path.join(dir, 'a.ts'), "export function greet(): string {\n  return 'hi';\n}\n");
    fs.writeFileSync(path.join(dir, 'b.ts'), "import { greet } from './a';\nexport function hello(): string {\n  external();\n  return greet();\n}\n");
    fs.writeFileSync(path.join(dir, 'c.ts'), 'export function lonely(): number {\n  return 1;\n}\n');
    writeRepoId(dir, repoId);
    const scip = path.join(out, 'index.scip');
    fs.writeFileSync(scip, Buffer.from([
      ...doc('a.ts', [occ(0, GREET, 1)]),
      ...doc('b.ts', [occ(1, HELLO, 1), occ(2, EXTERNAL), occ(3, GREET)]),
      ...doc('c.ts', [occ(0, LONELY, 1)]),
    ]));

    runCli(['index', '--no-local-state', '--quiet', dir, '--scip', scip]);
    const before = await unchangedRows(graph, repoId);

    await prepare?.(graph, repoId);

    fs.writeFileSync(path.join(dir, 'c.ts'), 'export function lonely(): number {\n  return 2;\n}\n');
    runCli(['sync', '--no-local-state', '--quiet', dir, '--scip', scip]);
    // The edited file itself must have been pushed.
    const edited = await admin.query<{ content_hash: string }>(`SELECT content_hash FROM ${quoteIdent(graph)}.files WHERE path = 'c.ts'`);
    expect(edited.rows[0]?.content_hash).toBe(createHash('sha256').update(fs.readFileSync(path.join(dir, 'c.ts'))).digest('hex'));
    return { before, after: await unchangedRows(graph, repoId) };
  }

  const EXPECTED = {
    nodes: ['a.ts:greet', 'b.ts:hello'],
    calls: ['hello->greet'],
    defs: [`a.ts:${GREET}`, `b.ts:${HELLO}`],
    refs: ['b.ts:scip-x npm dep . `dep`/external().'],
  };

  it('control: same version keeps the rows of unchanged files', async () => {
    const { before, after } = await syncAfterEdit('su-same');
    expect(before).toEqual(EXPECTED);
    expect(after).toEqual(EXPECTED);
  }, 180_000);

  it('new version keeps the rows of unchanged files', async () => {
    const { before, after } = await syncAfterEdit('su-new', ageRemote);
    expect(before).toEqual(EXPECTED);
    expect(after).toEqual(EXPECTED);
  }, 180_000);

  it('taking over a crashed run keeps the rows of unchanged files', async () => {
    const { before, after } = await syncAfterEdit('su-heal', crashedJob);
    expect(before).toEqual(EXPECTED);
    expect(after).toEqual(EXPECTED);
  }, 180_000);
});
