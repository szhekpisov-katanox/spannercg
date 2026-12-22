/**
 * PgStore graph operations (pg-fork): the nine `gql*` methods, checked
 * against an in-memory reference implementation of each GQL statement's
 * semantics on a small hand-built graph with cycles, hubs, dangling targets
 * and mixed edge kinds. Gated on SPANNERCG_PG_URL.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PgStore } from '../src/db/pg-store';
import type { Edge, EdgeKind, FileRecord, Node } from '../src/types';
import { describePg, pgGraphConfig, pgTestSchema } from './helpers/pg-test-env';

const node = (id: string, kind: Node['kind'] = 'function'): Node => ({
  id, kind, name: id.toUpperCase(), qualifiedName: `m.${id}`, filePath: `src/${id[0]}.ts`, language: 'typescript',
  startLine: 1, endLine: 2, startColumn: 0, endColumn: 1, updatedAt: 1,
});
const edge = (source: string, target: string, kind: EdgeKind, extra: Partial<Edge> = {}): Edge => ({
  source, target, kind, line: 1, column: 1, ...extra,
});

// a → b → c → d → a (call cycle), c → e, e → f (6 hops from a to … via chain below),
// chain: a → h1 → h2 → h3 → h4 → h5 → h6 → h7 (7 hops) and h7 → h8 (8 hops: out of range)
const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'i', 'j', 'k', 'x'];
const EDGES: Edge[] = [
  edge('a', 'b', 'calls'), edge('b', 'c', 'calls'), edge('c', 'd', 'calls'), edge('d', 'a', 'calls'),
  edge('c', 'e', 'calls'), edge('e', 'f', 'calls'), edge('a', 'e', 'references'),
  edge('a', 'h1', 'calls'), edge('h1', 'h2', 'calls'), edge('h2', 'h3', 'calls'), edge('h3', 'h4', 'calls'),
  edge('h4', 'h5', 'calls'), edge('h5', 'h6', 'calls'), edge('h6', 'h7', 'calls'), edge('h7', 'h8', 'calls'),
  // hierarchy
  edge('j', 'i', 'implements'), edge('k', 'i', 'extends'), edge('x', 'j', 'extends'),
  // heuristic (synthesized) links
  edge('b', 'f', 'calls', { provenance: 'heuristic' }), edge('f', 'k', 'references', { provenance: 'heuristic' }),
  edge('k', 'x', 'contains', { provenance: 'heuristic' }),
  // dangling target (no node row) must never be walked onto
  edge('e', 'ghost', 'calls'),
];

/** BFS distances over `calls` edges, restricted to existing nodes. */
function callDistances(seed: string): Map<string, number> {
  const dist = new Map([[seed, 0]]);
  let frontier = [seed];
  for (let d = 1; d <= 7 && frontier.length; d++) {
    const next: string[] = [];
    for (const u of frontier) {
      for (const e of EDGES) {
        if (e.source === u && e.kind === 'calls' && IDS.includes(e.target) && !dist.has(e.target)) {
          dist.set(e.target, d);
          next.push(e.target);
        }
      }
    }
    frontier = next;
  }
  return dist;
}

function closure(id: string, dir: 'outgoing' | 'incoming', kinds: EdgeKind[], maxDepth: number): string[] {
  const seen = new Set<string>();
  let frontier = [id];
  for (let d = 1; d <= maxDepth && frontier.length; d++) {
    const next: string[] = [];
    for (const u of frontier) {
      for (const e of EDGES) {
        if (!kinds.includes(e.kind)) continue;
        const [from, to] = dir === 'outgoing' ? [e.source, e.target] : [e.target, e.source];
        if (from === u && IDS.includes(to) && !seen.has(to)) {
          seen.add(to);
          next.push(to);
        }
      }
    }
    frontier = next;
  }
  return [...seen].sort();
}

describePg('PgStore graph ops (gql* parity with GQL semantics)', () => {
  let store: PgStore;
  beforeAll(async () => {
    store = await PgStore.create(pgGraphConfig(pgTestSchema('cg-gql')));
    const byFile = new Map<string, Node[]>();
    for (const id of IDS) {
      const n = node(id, id === 'i' ? 'interface' : id === 'j' || id === 'k' || id === 'x' ? 'class' : 'function');
      byFile.set(n.filePath, [...(byFile.get(n.filePath) ?? []), n]);
    }
    const fileOf = (id: string) => `src/${id[0]}.ts`;
    const bundles = [...byFile].map(([p, nodes]) => ({
      file: { path: p, contentHash: 'h', language: 'typescript', size: 1, modifiedAt: 1, indexedAt: 1, nodeCount: nodes.length } as FileRecord,
      nodes,
      edges: EDGES.filter((e) => fileOf(e.source) === p),
      refs: [],
    }));
    await store.storeFileBundles(bundles);
  }, 60_000);

  afterAll(async () => {
    await store?.dropDatabase().catch(() => undefined);
    await store?.close();
  });

  it('gqlFlowWitnesses: one shortest calls-path per reachable sink, ≤7 hops, deepest first', async () => {
    const sinks = ['c', 'f', 'h7', 'h8', 'a', 'i', 'ghost'];
    const got = await store.gqlFlowWitnesses('a', sinks);
    const dist = callDistances('a');
    const expected = sinks.filter((s) => s !== 'a' && dist.has(s)).map((s) => [s, dist.get(s)!] as const);
    expect(got.map((w) => [w.sink, w.hops]).sort()).toEqual([...expected].sort());
    // Deepest first.
    for (let k = 1; k < got.length; k++) expect(got[k - 1]!.hops).toBeGreaterThanOrEqual(got[k]!.hops);
    // Every witness is a real calls path from the seed to the sink of exactly `hops` edges.
    for (const w of got) {
      expect(w.pathIds[0]).toBe('a');
      expect(w.pathIds[w.pathIds.length - 1]).toBe(w.sink);
      expect(w.pathIds.length).toBe(w.hops + 1);
      for (let k = 0; k + 1 < w.pathIds.length; k++) {
        expect(EDGES.some((e) => e.kind === 'calls' && e.source === w.pathIds[k] && e.target === w.pathIds[k + 1])).toBe(true);
      }
    }
    expect(await store.gqlFlowWitnesses('a', [])).toEqual([]);
  });

  it('gqlFlowWitnessesMulti groups per seed and matches the single-seed form', async () => {
    const sinks = ['c', 'f', 'h7', 'a', 'd'];
    const multi = await store.gqlFlowWitnessesMulti(['a', 'c', 'nope'], sinks);
    expect([...multi.keys()]).toEqual(['a', 'c', 'nope']);
    expect(multi.get('nope')).toEqual([]);
    for (const seed of ['a', 'c']) {
      const single = await store.gqlFlowWitnesses(seed, sinks);
      expect(multi.get(seed)!.map((w) => [w.sink, w.hops]).sort()).toEqual(single.map((w) => [w.sink, w.hops]).sort());
    }
  });

  it('gqlNeighborhoodIds / Multi: the ≤2-hop mixed-direction union, existing nodes only', async () => {
    const ref = (id: string): Set<string> => {
      const one = (u: string) => EDGES.flatMap((e) =>
        [e.source === u ? e.target : null, e.target === u ? e.source : null]).filter((v): v is string => !!v && IDS.includes(v));
      const out = new Set<string>();
      for (const m of one(id)) {
        out.add(m);
        for (const n of one(m)) out.add(n);
      }
      return out;
    };
    for (const id of ['a', 'i', 'h4', 'f']) {
      const expected = ref(id);
      expected.delete(id);
      expect((await store.gqlNeighborhoodIds(id)).sort(), id).toEqual([...expected].sort());
    }
    const multi = new Set(await store.gqlNeighborhoodIdsMulti(['i', 'h4']));
    const expected = new Set(['i', 'h4', ...ref('i'), ...ref('h4')]);
    expect([...multi].sort()).toEqual([...expected].sort());
    expect(await store.gqlNeighborhoodIdsMulti([])).toEqual([]);
  });

  it('gqlDirectedClosureIds: bounded walk closure in both directions (cycles return the anchor)', async () => {
    for (const [id, dir, kinds, depth] of [
      ['a', 'outgoing', ['calls'], 3],
      ['a', 'outgoing', ['calls'], 10],
      ['i', 'incoming', ['implements', 'extends'], 5],
      ['x', 'outgoing', ['implements', 'extends'], 5],
      ['h8', 'incoming', ['calls'], 2],
    ] as const) {
      const got = (await store.gqlDirectedClosureIds(id, dir, [...kinds], depth)).sort();
      expect(got, `${id} ${dir} ${depth}`).toEqual(closure(id, dir, [...kinds], depth));
    }
  });

  it('gqlSupertypeImplCounts and gqlImplementerCounts', async () => {
    const rows = await store.gqlSupertypeImplCounts(['j', 'k', 'x', 'a']);
    expect(rows.map((r) => `${r.node}>${r.supertype}:${r.implementers}`).sort()).toEqual(['j>i:2', 'k>i:2', 'x>j:1']);
    const counts = await store.gqlImplementerCounts(['i', 'j', 'a']);
    expect(Object.fromEntries(counts)).toEqual({ i: 2, j: 1 });
  });

  it('metadata CAS: serializes concurrent writers on one key, including an absent row', async () => {
    expect(await store.getMetadata('cas-key')).toBeNull();
    // Ten racers all expect "absent"; exactly one may win.
    const wins = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      store.casMetadata('cas-key', `v${i}`, (cur) => cur === null)));
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await store.getMetadata('cas-key')).toMatch(/^v\d$/);
    expect(await store.stampMetadataAtomic({ a: '1', b: '2' }, { key: 'cas-key', expect: (c) => c === 'nope' })).toBe(false);
    expect(await store.getMetadata('a')).toBeNull();
    expect(await store.stampMetadataAtomic({ a: '1', b: '2' }, { key: 'cas-key', expect: (c) => c !== null })).toBe(true);
    expect([await store.getMetadata('a'), await store.getMetadata('b')]).toEqual(['1', '2']);
  });

  it('gqlSynthEdges / gqlHeuristicTouchIds: heuristic caller/callee kinds only', async () => {
    const synth = await store.gqlSynthEdges(['b', 'k']);
    expect(synth.map((e) => `${e.source}-${e.kind}->${e.target}:${e.sourceName}>${e.targetName}`)).toEqual([
      'b-calls->f:B>F',
      'f-references->k:F>K',
    ]);
    expect(await store.gqlSynthEdges(['b', 'k'], 1)).toHaveLength(1);
    expect([...(await store.gqlHeuristicTouchIds(['b', 'k', 'x', 'a']))].sort()).toEqual(['b', 'k']);
  });
});
