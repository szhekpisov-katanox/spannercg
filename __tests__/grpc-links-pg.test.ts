/**
 * Cross-repo gRPC links over PostgreSQL: the registry rows, and then the whole
 * path through the real CLI (index, sync) to the MCP tools' answers.
 *
 * Gated on SPANNERCG_PG_URL; needs `npm run build` (spawns dist/).
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { createPgPool, quoteIdent, type PgPool } from '../src/db/pg-client';
import { toPgConnectionConfig } from '../src/db/pg-profile';
import { defaultSpannerDatabaseId, writeRepoId } from '../src/db/spanner-config';
import { computeFingerprint } from '../src/db/spanner-push';
import { ToolHandler } from '../src/mcp/tools';
import { RegistryStore } from '../src/registry/registry-store';
import { GO_CALLER, GO_SERVER, KT_HANDLER, writeGoRepo, writeKotlinRepo } from './helpers/grpc-fixture';
import { checkGrpcPush } from './helpers/grpc-push-check';
import { describePg, PG_URL, pgTestSchema } from './helpers/pg-test-env';

const CLI = path.join(__dirname, '..', 'dist', 'bin', 'codegraph.js');
const HEADING = '**Across repos (gRPC, matched by service and method name)**';

describePg('cross-repo gRPC links (PostgreSQL)', () => {
  it('both ends meet under the shared symbol', async () => {
    const store = await RegistryStore.create({ backend: 'postgres', instance: 'default', database: pgTestSchema('cg-grpcreg'), endpoint: PG_URL } as never);
    try {
      await checkGrpcPush(store);
    } finally {
      await store.dropDatabase().catch(() => undefined);
      await store.close();
    }
  }, 120_000);
});

describePg('cross-repo gRPC links through the CLI and the tools (PostgreSQL)', () => {
  const registry = pgTestSchema('cg-grpcj');
  const goRepo = `acme/${pgTestSchema('api')}`;
  const ktRepo = `acme/${pgTestSchema('ord')}`;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  let admin: PgPool;
  let base: string;
  let goDir: string;
  let ktDir: string;
  let goScip: string;
  let ktScip: string;
  let ktHandler: ToolHandler;
  let goHandler: ToolHandler;
  const graphs: CodeGraph[] = [];

  function runCli(args: string[]): string {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('SPANNERCG_')) env[k] = v;
    return execFileSync(process.execPath, [CLI, ...args], {
      env: { ...env, SPANNERCG_TELEMETRY: '0', SPANNERCG_NO_WATCH: '1', SPANNERCG_NO_DAEMON: '1' },
      stdio: 'pipe', timeout: 120_000, encoding: 'utf8',
    });
  }

  const ask = async (h: ToolHandler, tool: string, args: Record<string, unknown>): Promise<string> => {
    const res = await h.execute(tool, args);
    expect(res.isError).toBeFalsy();
    return res.content[0]!.text;
  };

  const grpcRows = async (repoId: string): Promise<string[]> => {
    const r = quoteIdent(registry);
    const { rows } = await admin.query<{ v: string }>(
      `SELECT 'def ' || file_path || ' ' || symbol_norm AS v FROM ${r}.symbol_defs WHERE repo_id = $1 AND symbol_norm LIKE 'grpc %'
       UNION ALL SELECT 'ref ' || file_path || ' ' || symbol_norm FROM ${r}.symbol_refs WHERE repo_id = $1 AND symbol_norm LIKE 'grpc %'`, [repoId]);
    return rows.map((x) => x.v).sort();
  };
  const GO_ROWS = [`def ${GO_SERVER} grpc . . . StockService#Reserve().`, `ref ${GO_CALLER} grpc . . . OrderService#CreateOrder().`];

  /** What a client from before this feature left behind: no gRPC rows, and
   *  receipts without the registry row version. */
  async function ageRegistry(repoId: string): Promise<void> {
    const r = quoteIdent(registry);
    const g = quoteIdent(defaultSpannerDatabaseId(repoId));
    for (const t of ['symbol_defs', 'symbol_refs']) {
      await admin.query(`DELETE FROM ${r}.${t} WHERE repo_id = $1 AND symbol_norm LIKE 'grpc %'`, [repoId]);
    }
    const files = await admin.query<{ path: string; content_hash: string; extractor_version: string; scip_doc_hash: string | null }>(
      `SELECT path, content_hash, extractor_version, scip_doc_hash FROM ${g}.files`);
    for (const f of files.rows) {
      await admin.query(`UPDATE ${r}.registry_files SET fingerprint = $1 WHERE repo_id = $2 AND file_path = $3`,
        [computeFingerprint(f.content_hash, f.extractor_version, f.scip_doc_hash ?? undefined), repoId, f.path]);
    }
  }

  beforeAll(async () => {
    expect(fs.existsSync(CLI), 'run `npm run build` first').toBe(true);
    admin = createPgPool(toPgConnectionConfig(PG_URL!), 'public');
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-grpc-j-'));
    process.env.XDG_CONFIG_HOME = path.join(base, 'xdg');
    fs.mkdirSync(path.join(base, 'xdg', 'spannercg'), { recursive: true });
    fs.writeFileSync(path.join(base, 'xdg', 'spannercg', 'config.json'),
      JSON.stringify({ backend: 'postgres', endpoint: PG_URL, registryDatabase: registry }));
    __clearAttachCachesForTests();
    goDir = path.join(base, 'go');
    ktDir = path.join(base, 'kt');
    for (const d of [goDir, ktDir]) fs.mkdirSync(d);
    writeRepoId(goDir, goRepo);
    writeRepoId(ktDir, ktRepo);
    goScip = writeGoRepo(goDir, base);
    ktScip = writeKotlinRepo(ktDir, base);
    runCli(['index', goDir, '--scip', goScip]);
    runCli(['index', ktDir, '--scip', ktScip]);
    for (const dir of [ktDir, goDir]) graphs.push(await CodeGraph.openForQueries(dir));
    ktHandler = new ToolHandler(graphs[0]!);
    goHandler = new ToolHandler(graphs[1]!);
  }, 240_000);

  afterAll(async () => {
    ktHandler?.closeAll();
    goHandler?.closeAll();
    for (const cg of graphs) cg.close();
    for (const s of [registry, defaultSpannerDatabaseId(goRepo), defaultSpannerDatabaseId(ktRepo)]) {
      await admin?.query(`DROP SCHEMA IF EXISTS ${quoteIdent(s)} CASCADE`).catch(() => undefined);
    }
    await admin?.end();
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
    __clearAttachCachesForTests();
    if (base) fs.rmSync(base, { recursive: true, force: true });
  });

  const lineIn = (dir: string, file: string, needle: string): number =>
    fs.readFileSync(path.join(dir, file), 'utf8').split('\n').findIndex((l) => l.includes(needle)) + 1;
  const goCaller = (): string =>
    `- \`OrderHandler.createOrder\` implements \`OrderService/CreateOrder\`\n  - called by ${goRepo} — \`OrderWrapper.PlaceOrder\` — ${GO_CALLER}:${lineIn(goDir, GO_CALLER, 'w.client.CreateOrder')}`;

  it('callers of a handler with no local callers lists the Go caller', async () => {
    const text = await ask(ktHandler, 'spannercg_callers', { symbol: 'createOrder' });
    expect(text).toBe(`No callers found for "createOrder"\n\n${HEADING}\n${goCaller()}`);
  });

  it('callees of the Go caller lists the Kotlin handler', async () => {
    const text = await ask(goHandler, 'spannercg_callees', { symbol: 'PlaceOrder' });
    expect(text).toContain(`${HEADING}\n- \`OrderWrapper.PlaceOrder\` calls \`OrderService/CreateOrder\`\n`
      + `  - implemented by ${ktRepo} — \`OrderHandler.createOrder\` — ${KT_HANDLER}:${lineIn(ktDir, KT_HANDLER, 'fun createOrder')}`);
  });

  it('impact lists direct callers and names the next repo', async () => {
    const text = await ask(ktHandler, 'spannercg_impact', { symbol: 'createOrder' });
    expect(text).toContain(goCaller());
    expect(text).toContain(`> Direct callers only. To go further, run spannercg_impact on a caller with \`repo\`: ${goRepo}.`);
  });

  it('explore lists both directions, and the CLI prints the same section and exits', async () => {
    const text = await ask(ktHandler, 'spannercg_explore', { query: 'createOrder restock' });
    expect(text).toContain(goCaller());
    expect(text).toContain(`- \`OrderHandler.restock\` calls \`StockService/Reserve\`\n  - implemented by ${goRepo} — \`StockServer.Reserve\` — ${GO_SERVER}:`);
    const t0 = Date.now();
    expect(runCli(['explore', 'createOrder', 'restock', '-p', ktDir])).toContain(goCaller());
    expect(Date.now() - t0).toBeLessThan(9_000); // an open pool would hold it for 10 s
  });

  it('a symbol without a gRPC link gets no section', async () => {
    expect(await ask(goHandler, 'spannercg_callers', { symbol: 'OrderWrapper' })).not.toContain('gRPC');
  });

  it('a sync with the same artifact upgrades a repo that an older client wrote', async () => {
    expect(await grpcRows(goRepo)).toEqual(GO_ROWS);
    await ageRegistry(goRepo);
    expect(await grpcRows(goRepo)).toEqual([]);
    runCli(['sync', goDir, '--scip', goScip]);
    expect(await grpcRows(goRepo)).toEqual(GO_ROWS);
  }, 120_000);

  it('a stateless sync keeps the rows of unloaded files, also over old receipts', async () => {
    const r = quoteIdent(registry);
    const symbols = async (file: string): Promise<number> => (await admin.query<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM ${r}.symbol_defs WHERE repo_id = $1 AND file_path = $2)
            + (SELECT COUNT(*) FROM ${r}.symbol_refs WHERE repo_id = $1 AND file_path = $2) AS n`, [goRepo, file])).rows[0]!.n;

    // Edit the server only; the caller is not loaded and keeps its row.
    fs.appendFileSync(path.join(goDir, GO_SERVER), '\n// edited\n');
    runCli(['sync', goDir, '--no-local-state', '--scip', goScip]);
    expect(await grpcRows(goRepo)).toEqual(GO_ROWS);

    // Edit the caller only.
    fs.appendFileSync(path.join(goDir, GO_CALLER), '\n// edited\n');
    runCli(['sync', goDir, '--no-local-state', '--scip', goScip]);
    expect(await grpcRows(goRepo)).toEqual(GO_ROWS);

    await ageRegistry(goRepo);
    const before = await symbols('pb/order_grpc.pb.go');
    expect(before).toBeGreaterThan(0);
    fs.appendFileSync(path.join(goDir, GO_SERVER), '// again\n');
    runCli(['sync', goDir, '--no-local-state', '--scip', goScip]);
    expect(await symbols('pb/order_grpc.pb.go')).toBe(before);
  }, 180_000);
});
