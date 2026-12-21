/**
 * PgRegistryStore data plane (pg-fork): openOrCreate, ensureRepo, the symbol
 * push (receipt with its data, replay-idempotent, removals), key pre-read,
 * the cross-repo lookup, counts and purge. It also drives the upstream
 * drop-repo plan/execute against PgStore + PgRegistryStore, injected
 * directly. Gated on SPANNERCG_PG_URL.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHash } from 'crypto';
import { PgRegistryStore } from '../src/registry/pg-registry-store';
import type { RegistryFileBundle, RegistryStore } from '../src/registry/registry-store';
import { executeDropRepo, planDropRepo } from '../src/registry/drop-repo';
import { PgStore } from '../src/db/pg-store';
import type { SpannerStore } from '../src/db/spanner-store';
import type { FileRecord } from '../src/types';
import { describePg, PG_URL, pgGraphConfig, pgTestSchema } from './helpers/pg-test-env';

const h = (s: string): Buffer => createHash('sha256').update(s).digest();

function bundle(path: string, fingerprint: string, syms: string[], uses: string[] = []): RegistryFileBundle {
  return {
    path,
    fingerprint,
    defs: syms.map((s) => ({ symbolHash: h(s), symbolNorm: s, symbolFull: `pkg.${s}`, nodeId: `n-${s}`, kind: 'function' })),
    refs: uses.map((s) => ({ symbolHash: h(s), symbolNorm: s, symbolFull: `pkg.${s}`, edgeKind: 'calls', nodeId: `n-${path}`, occCount: 2, firstLine: 7 })),
  };
}

describePg('PgRegistryStore data plane', () => {
  const schema = pgTestSchema('codegraph-reg-data');
  const cfg = { backend: 'postgres', instance: 'default', database: schema, endpoint: PG_URL } as never;
  let store: PgRegistryStore;
  let reg: RegistryStore;

  beforeAll(async () => {
    store = await PgRegistryStore.openOrCreate(cfg);
    reg = store as unknown as RegistryStore;
  });

  afterAll(async () => {
    await store?.dropDatabase().catch(() => undefined);
    await store?.close();
  });

  it('openOrCreate is idempotent and race-safe', async () => {
    const again = await Promise.all([PgRegistryStore.openOrCreate(cfg), PgRegistryStore.openOrCreate(cfg)]);
    for (const s of again) {
      expect(await s.listRepos()).toBeInstanceOf(Array);
      await s.close();
    }
  });

  it('ensureRepo inserts once, refreshes graph_database, and never clobbers coordination state', async () => {
    await reg.ensureRepo('alpha', { graphDatabase: 'cg-alpha-1', gitRemote: 'git@x:alpha.git', defaultBranch: 'main' });
    const ledgerish = await reg.runTransaction(async (txn) => {
      txn.update('repos', { repo_id: 'alpha', writer_epoch: 9, head_sha: 'h1' });
      await txn.commit();
      return true;
    });
    expect(ledgerish).toBe(true);
    await reg.ensureRepo('alpha', { graphDatabase: 'cg-alpha-2' });
    const row = await reg.getRepo('alpha');
    expect(row).toMatchObject({
      graph_database: 'cg-alpha-2', git_remote: 'git@x:alpha.git', default_branch: 'main',
      writer_epoch: 9, head_sha: 'h1', artifact_policy: 'optional', languages: null,
    });
    expect((await reg.listRepos()).map((r) => r.repo_id)).toContain('alpha');
  });

  it('pushes symbol bundles with receipts, replays idempotently, and removes files', async () => {
    await reg.ensureRepo('beta', { graphDatabase: 'cg-beta' });
    const v1 = [bundle('a.ts', 'fa1', ['Foo', 'Bar'], ['Baz']), bundle('b.ts', 'fb1', ['Baz'])];
    const keys0 = await reg.getExistingSymbolKeys('beta', ['a.ts', 'b.ts']);
    let fenceChecks = 0;
    await reg.pushFileBundles('beta', v1, [], keys0, async () => { fenceChecks++; });
    expect(fenceChecks).toBeGreaterThan(0);
    await reg.pushFileBundles('beta', v1, [], keys0); // at-least-once replay
    expect(Object.fromEntries(await reg.getRegistryFiles('beta'))).toEqual({ 'a.ts': 'fa1', 'b.ts': 'fb1' });
    expect(await reg.countRepoData('beta')).toEqual({ files: 2, defs: 3, refs: 1, jobs: 0 });

    const keys = await reg.getExistingSymbolKeys('beta', ['a.ts']);
    expect(keys.defKeys.get('a.ts')!.map((b) => b.toString('hex')).sort()).toEqual([h('Foo'), h('Bar')].map((b) => b.toString('hex')).sort());
    expect(keys.refKeys.get('a.ts')).toEqual([{ hash: h('Baz'), edgeKind: 'calls' }]);

    // a.ts changes (Bar gone), b.ts removed.
    await reg.pushFileBundles('beta', [bundle('a.ts', 'fa2', ['Foo'])], ['b.ts'], keys);
    expect(Object.fromEntries(await reg.getRegistryFiles('beta'))).toEqual({ 'a.ts': 'fa2' });
    expect(await reg.countRepoData('beta')).toEqual({ files: 1, defs: 1, refs: 0, jobs: 0 });

    const look = await reg.lookupSymbol(h('Foo'));
    expect(look.defs).toEqual([{ repoId: 'beta', filePath: 'a.ts', symbolNorm: 'Foo', nodeId: 'n-Foo', kind: 'function' }]);
    expect((await reg.lookupSymbol(h('Bar'))).defs).toEqual([]);
  });

  it('cross-repo lookup sees defs and refs from every repo', async () => {
    await reg.ensureRepo('gamma', { graphDatabase: 'cg-gamma' });
    await reg.pushFileBundles('gamma', [bundle('use.ts', 'fu', [], ['Foo'])], [], { defKeys: new Map(), refKeys: new Map() });
    const look = await reg.lookupSymbol(h('Foo'));
    expect(look.defs.map((d) => d.repoId)).toEqual(['beta']);
    expect(look.refs).toEqual([{ repoId: 'gamma', filePath: 'use.ts', symbolNorm: 'Foo', edgeKind: 'calls', nodeId: 'n-use.ts', occCount: 2, firstLine: 7 }]);
  });

  it('SPANNERCG_TEST_REGISTRY_FAIL_AFTER trips before the next request', async () => {
    process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER = '0';
    try {
      await expect(reg.pushFileBundles('gamma', [bundle('x.ts', 'fx', ['X'])], [], { defKeys: new Map(), refKeys: new Map() }))
        .rejects.toThrow(/FAIL_AFTER tripped after 0/);
    } finally {
      delete process.env.SPANNERCG_TEST_REGISTRY_FAIL_AFTER;
    }
    expect((await reg.getRegistryFiles('gamma')).has('x.ts')).toBe(false);
  });

  it('purgeRepo deletes children first and the repo row last', async () => {
    const progress: string[] = [];
    const out = await reg.purgeRepo('beta', (table, n) => progress.push(`${table}:${n}`));
    expect(out).toEqual({ refs: 0, defs: 1, files: 1, jobs: 0 });
    expect(progress).toEqual(['symbol_defs:1', 'registry_files:1']);
    expect(await reg.getRepo('beta')).toBeNull();
    expect(await reg.countRepoData('beta')).toEqual({ files: 0, defs: 0, refs: 0, jobs: 0 });
  });

  it('upstream drop-repo: plan + execute drop the registry rows and the graph schema', async () => {
    const graphDb = pgTestSchema('cg-drop-me');
    const graph = await PgStore.create(pgGraphConfig(graphDb));
    await graph.storeFileBundles([{
      file: { path: 'm.ts', contentHash: 'c', language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: 1 } as FileRecord,
      nodes: [{ id: 'n1', kind: 'function', name: 'm', qualifiedName: 'm', filePath: 'm.ts', language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 1 }],
      edges: [], refs: [],
    }]);
    await graph.close();
    await reg.ensureRepo('delta', { graphDatabase: graphDb });
    await reg.pushFileBundles('delta', [bundle('m.ts', 'fm', ['M'])], [], { defKeys: new Map(), refKeys: new Map() });

    const plan = await planDropRepo(reg, 'delta');
    expect(plan).toMatchObject({ repoRowExists: true, graphDatabase: graphDb, liveWriter: null });
    const openGraph = async (db: string) => PgStore.open(pgGraphConfig(db)) as unknown as SpannerStore;
    const res = await executeDropRepo({ reg, openGraph, plan, unbindRoot: null });
    expect(res.graphDatabase).toBe('dropped');
    expect(res.registry).toMatchObject({ defs: 1, files: 1 });
    const probe = PgStore.open(pgGraphConfig(graphDb));
    await expect(probe.getMetadata('k')).rejects.toMatchObject({ grpcCode: 5 });
    await probe.close();

    // Re-running a finished drop converges: graph already gone.
    const again = await executeDropRepo({ reg, openGraph, plan: await planDropRepo(reg, 'delta', { localGraphDatabase: graphDb }), unbindRoot: null });
    expect(again.graphDatabase).toBe('not-found');
  });
});
