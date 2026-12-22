/**
 * The "Across repos (gRPC …)" section in the MCP tools, against a real local
 * index and a fake registry: outages and their time limit, edits since the last
 * push, unreadable far graphs, the link limit, and long answers.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';
import { RepoRouter, type LinkRegistry } from '../src/mcp/repo-router';
import { ToolHandler } from '../src/mcp/tools';
import { grpcSymbol } from '../src/registry/grpc-links';
import { symbolHash } from '../src/registry/symbol-parser';
import type { RegistryRepoRow, SymbolLookup } from '../src/registry/registry-store';
import type { Node } from '../src/types';

const HEADING = '**Across repos (gRPC, matched by service and method name)**';
const NOT_CHECKED = 'Cross-repo gRPC links were not checked';
const FILE = 'src/OrderHandler.kt';
const SOURCE = `class OrderHandler {
    fun createOrder(id: String): String {
        return id
    }

    fun cancelOrder(id: String): String {
        return id
    }

    fun restock(id: String): String {
        return id
    }
}
`;
const ENV = { SPANNERCG_SPANNER_BACKEND: 'postgres', SPANNERCG_SPANNER_ENDPOINT: 'postgres://nobody@localhost:1/none' };

type Def = SymbolLookup['defs'][number];
type Ref = SymbolLookup['refs'][number];

describe('cross-repo gRPC section', () => {
  let dir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;
  let defs: Def[];
  let refs: Ref[];
  let registryCalls: number;
  let registry: LinkRegistry;
  let openGraph: () => Promise<CodeGraph>;
  const saved: Record<string, string | undefined> = {};

  const nodeId = async (name: string): Promise<string> =>
    (await cg.getNodesInFile(FILE)).find((n) => n.name === name)!.id;
  const def = (method: string, over: Partial<Def> = {}): Def =>
    ({ repoId: 'acme/orders', filePath: FILE, symbolNorm: grpcSymbol('OrderService', method), nodeId: 'x', kind: 'method', ...over });
  const ref = (method: string, over: Partial<Ref> = {}): Ref =>
    ({ repoId: 'acme/api', filePath: 'internal/order.go', symbolNorm: grpcSymbol('OrderService', method), edgeKind: 'calls', nodeId: 'go1', occCount: 1, firstLine: 84, ...over });
  const ask = async (tool: string, args: Record<string, unknown>): Promise<string> => {
    const res = await handler.execute(tool, args);
    expect(res.isError).toBeFalsy();
    return res.content[0]!.text;
  };
  const useRouter = (): void => {
    handler.setRepoRouter(new RepoRouter(
      { backend: 'postgres', instance: 'default', endpoint: ENV.SPANNERCG_SPANNER_ENDPOINT } as never,
      {
        listRepos: async () => ['acme/api', 'acme/orders'].map((id) => ({
          repo_id: id, graph_database: `cg-${id}`, head_sha: null, languages: null, updated_at: '2026-01-01T00:00:00Z',
        }) as RegistryRepoRow),
        openGraph: () => openGraph(),
        openRegistry: async () => registry,
        resolveFreshnessTtlMs: 0,
      }
    ));
  };

  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
    __clearAttachCachesForTests();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-grpc-sec-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, FILE), SOURCE);
    fs.writeFileSync(path.join(dir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/orders' }));
    cg = await CodeGraph.init(dir, { index: false });
    await cg.indexAll();
    defs = [def('CreateOrder', { nodeId: await nodeId('createOrder') }), def('CancelOrder', { nodeId: await nodeId('cancelOrder') })];
    refs = [ref('CreateOrder')];
    registryCalls = 0;
    registry = {
      getGrpcRows: async (repoId, paths) => {
        registryCalls++;
        const mine = <T extends Def | Ref>(rows: T[]): T[] => rows.filter((r) => r.repoId === repoId && paths.includes(r.filePath));
        return { defs: mine(defs), refs: mine(refs) };
      },
      lookupSymbol: async (hash) => {
        registryCalls++;
        const same = <T extends Def | Ref>(rows: T[]): T[] => rows.filter((r) => symbolHash(r.symbolNorm).equals(hash));
        return { defs: same(defs), refs: same(refs) };
      },
      close: async () => undefined,
    };
    openGraph = async () => ({
      getNodesByIdsBatched: async (ids: string[]) =>
        new Map(ids.map((id) => [id, { id, qualifiedName: 'orderService::CreateOrder', startLine: 80 } as Node])),
      destroy: () => undefined,
    }) as unknown as CodeGraph;
    handler = new ToolHandler(cg);
    useRouter();
  });

  afterEach(() => {
    handler.closeAll();
    cg.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    __clearAttachCachesForTests();
  });

  const LINKED = `${HEADING}
- \`OrderHandler.createOrder\` implements \`OrderService/CreateOrder\`
  - called by acme/api — \`orderService.CreateOrder\` — internal/order.go:84`;

  it('lists the caller of a handler that has no local callers', async () => {
    expect(await ask('spannercg_callers', { symbol: 'createOrder' })).toBe(`No callers found for "createOrder"\n\n${LINKED}`);
  });

  it('lists nothing for a method without a caller, or for its own row', async () => {
    refs.push(ref('CancelOrder', { repoId: 'acme/orders', filePath: FILE, nodeId: defs[1]!.nodeId }));
    expect(await ask('spannercg_callers', { symbol: 'cancelOrder' })).toBe('No callers found for "cancelOrder"');
    expect(await ask('spannercg_callers', { symbol: 'restock' })).toBe('No callers found for "restock"');
  });

  it('keeps the answer unchanged when the repo has no identity', async () => {
    fs.rmSync(path.join(dir, 'spannercg.json'));
    expect(await ask('spannercg_callers', { symbol: 'createOrder' })).toBe('No callers found for "createOrder"');
    expect(registryCalls).toBe(0);
  });

  it('a registry that never answers costs about a second once, and is then skipped', async () => {
    registry.getGrpcRows = () => { registryCalls++; return new Promise(() => undefined); };
    const t0 = Date.now();
    const text = await ask('spannercg_callers', { symbol: 'createOrder' });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(text).toMatch(/^No callers found for "createOrder"\n\n/);
    expect(text).toContain(NOT_CHECKED);

    const t1 = Date.now();
    expect(await ask('spannercg_callers', { symbol: 'cancelOrder' })).toContain(NOT_CHECKED);
    expect(Date.now() - t1).toBeLessThan(500);
    expect(registryCalls).toBe(1);
  });

  it('matches a handler by name after an edit above it changed its id', async () => {
    fs.writeFileSync(path.join(dir, FILE), `// one\n// two\n${SOURCE}`);
    await cg.sync();
    expect(await nodeId('createOrder')).not.toBe(defs[0]!.nodeId);
    expect(await ask('spannercg_callers', { symbol: 'createOrder' })).toContain(LINKED);
    expect(await ask('spannercg_callers', { symbol: 'cancelOrder' })).not.toContain('gRPC');
  });

  it('lists a call that matches no symbol, or may be a second caller, for the file', async () => {
    defs = [def('Reserve', { repoId: 'acme/api', filePath: 'grpc/server.go', nodeId: 'go2' })];
    refs = [ref('Reserve', { repoId: 'acme/orders', filePath: FILE, nodeId: 'method:gone', firstLine: 9 })];
    const expected = `- \`${FILE}\` calls \`OrderService/Reserve\` (matched to the file, not to one function)
  - implemented by acme/api — \`orderService.CreateOrder\` — grpc/server.go:80`;
    expect(await ask('spannercg_callees', { symbol: 'restock' })).toContain(expected);

    const other = await nodeId('cancelOrder');
    refs = [{ ...refs[0]!, nodeId: other, occCount: 2 }];
    expect(await ask('spannercg_callees', { symbol: 'restock' })).toContain(expected);
    refs = [{ ...refs[0]!, occCount: 1 }];
    expect(await ask('spannercg_callees', { symbol: 'restock' })).not.toContain('gRPC');
  });

  it('shows the file when the other graph cannot be opened', async () => {
    openGraph = async () => { throw new Error('no such graph'); };
    expect(await ask('spannercg_callers', { symbol: 'createOrder' })).toContain(
      '- `OrderHandler.createOrder` implements `OrderService/CreateOrder`\n  - called by acme/api — internal/order.go:84');
  });

  it('lists 10 links, production before tests, in a fixed order, and counts the rest', async () => {
    refs = [
      ref('CreateOrder', { filePath: 'a/a_test.go' }),
      ...Array.from({ length: 11 }, (_, i) => ref('CreateOrder', { filePath: `svc/f${String(10 - i).padStart(2, '0')}.go`, nodeId: `n${i}` })),
    ];
    const text = await ask('spannercg_callers', { symbol: 'createOrder' });
    const files = [...text.matchAll(/— (\S+\.go):84/g)].map((m) => m[1]);
    expect(files).toEqual(Array.from({ length: 10 }, (_, i) => `svc/f${String(i).padStart(2, '0')}.go`));
    expect(text).toContain('- ... and 2 more');
  });

  it('survives the cut of a long answer', async () => {
    const callers = Array.from({ length: 100 }, (_, i) =>
      `fun caller${i}${'x'.repeat(160)}(h: OrderHandler): String {\n    return h.createOrder("a")\n}\n`).join('\n');
    fs.writeFileSync(path.join(dir, 'src/Callers.kt'), callers);
    await cg.sync();
    const text = await ask('spannercg_callers', { symbol: 'createOrder', limit: 100 });
    expect(text).toContain('... (output truncated)');
    expect(text.endsWith(LINKED)).toBe(true);
    expect(text.length).toBeLessThan(15_100);
  });

  it('explore and impact carry the section', async () => {
    expect(await ask('spannercg_explore', { query: 'createOrder' })).toContain(LINKED);
    const impact = await ask('spannercg_impact', { symbol: 'createOrder' });
    expect(impact).toContain(LINKED);
    expect(impact).toContain('> Direct callers only. To go further, run spannercg_impact on a caller with `repo`: acme/api.');
  });
});
