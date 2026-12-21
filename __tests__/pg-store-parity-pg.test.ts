/**
 * PgStore read-path parity suite (pg-fork), cloned from spanner-store.test.ts.
 *
 * Index a small fixture into SQLite, load it into a throwaway Postgres schema
 * through PgStore's real write path, then run the same GraphStore reads and
 * GraphTraverser traversals against both stores and require equal results.
 *
 * Gated on SPANNERCG_PG_URL (see helpers/pg-test-env.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { SqliteStore } from '../src/db/sqlite-store';
import { PgStore } from '../src/db/pg-store';
import type { GraphStore } from '../src/db/driver';
import { QueryBuilder } from '../src/db/queries';
import { GraphTraverser } from '../src/graph/traversal';
import type { Edge, Node } from '../src/types';
import { describePg, pgGraphConfig, pgTestSchema } from './helpers/pg-test-env';

const DB_ID = pgTestSchema('cg-pgparity');

const edgeKey = (e: Edge) =>
  `${e.source}|${e.target}|${e.kind}|${e.line ?? -1}|${e.column ?? -1}|${e.provenance ?? ''}`;
const sortedEdgeKeys = (edges: Edge[]) => edges.map(edgeKey).sort();
const nodeIds = (nodes: Node[]) => nodes.map((n) => n.id).sort();

describePg('PgStore read-path parity with SqliteStore', () => {
  let tmpDir: string;
  let cg: CodeGraph;
  let sqlite: SqliteStore;
  let spanner: PgStore;
  let fixture: {
    bundles: Array<{ file: import('../src/types').FileRecord; nodes: Node[]; edges: Edge[]; refs: never[] }>;
    allEdges: Edge[];
    nodeById: Map<string, Node>;
  };

  beforeAll(async () => {
    // --- 1. Fixture project, indexed into SQLite the normal way. ---
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-spanner-parity-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'base.ts'),
      `export class BaseService {
  start(): void {
    this.configure();
  }
  configure(): void {}
}
export interface Runner {
  run(): void;
}
`
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'worker.ts'),
      `import { BaseService, Runner } from './base';

export class WorkerService extends BaseService implements Runner {
  run(): void {
    this.start();
    helper();
  }
}

export function helper(): number {
  return 42;
}
`
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'main.ts'),
      `import { WorkerService } from './worker';

export function main(): void {
  const w = new WorkerService();
  w.run();
}
`
    );
    cg = await CodeGraph.init(tmpDir, {
      config: { include: ['src/**/*.ts'], exclude: [] },
    } as never);
    await cg.indexAll();
    const queries = (cg as unknown as { queries: QueryBuilder }).queries;
    sqlite = new SqliteStore(queries);

    // --- 2. Throwaway Postgres schema with the SpannerCG tables. ---
    spanner = await PgStore.create(pgGraphConfig(DB_ID));

    // --- 3. Load the graph through the REAL write path: group the
    // SQLite-indexed rows into per-file bundles (a bundle's edges are the
    // ones its file OWNS — source node lives in the file) and hand them to
    // storeFileBundles, which runs the three-stage batchWrite flush.
    const raw = (cg as unknown as { db: { getDb(): { prepare(sql: string): { all(...a: unknown[]): unknown[] } } } }).db.getDb();
    const sqliteNodes = [...(await sqlite.getNodesByIds(
      (raw.prepare('SELECT id FROM nodes').all() as Array<{ id: string }>).map((r) => r.id)
    )).values()];
    const nodeById = new Map(sqliteNodes.map((n) => [n.id, n]));
    const allEdges: Edge[] = (raw.prepare('SELECT * FROM edges').all() as Array<Record<string, unknown>>).map((r) => ({
      source: r.source as string,
      target: r.target as string,
      kind: r.kind as Edge['kind'],
      line: (r.line as number | null) ?? undefined,
      column: (r.col as number | null) ?? undefined,
      provenance: (r.provenance as Edge['provenance']) ?? undefined,
      metadata: r.metadata ? JSON.parse(r.metadata as string) : undefined,
    }));
    const files = await sqlite.getAllFiles();

    const bundles = files.map((file) => ({
      file,
      nodes: sqliteNodes
        .filter((n) => n.filePath === file.path)
        .sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0)),
      edges: allEdges.filter((e) => nodeById.get(e.source)?.filePath === file.path),
      refs: [] as never[],
    }));
    // Every edge must be owned by exactly one file (its source's file) — a
    // dropped edge here would silently weaken every parity assertion below.
    expect(bundles.reduce((n, b) => n + b.edges.length, 0)).toBe(
      new Set(allEdges.map((e) => `${e.source}|${e.target}|${e.kind}|${e.line ?? -1}|${e.column ?? -1}`)).size
    );
    await spanner.storeFileBundles(bundles);
    // Lifecycle metadata (index_state etc.) is written by the facade, not by
    // file bundles — phase 5 wires that; mirror it here via setMetadata so
    // metadata parity is testable.
    const metaRows = raw.prepare('SELECT key, value FROM project_metadata').all() as Array<{ key: string; value: string }>;
    for (const m of metaRows) await spanner.setMetadata(m.key, m.value);
    // Kept for the delete/re-index round-trip test below.
    fixture = { bundles, allEdges, nodeById };
  }, 180_000);

  afterAll(async () => {
    try {
      await spanner?.dropDatabase();
    } catch {
      /* best-effort cleanup */
    }
    try {
      await spanner?.close();
    } catch {
      /* ignore */
    }
    cg?.destroy();
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  }, 60_000);

  /** Run the same call against both stores and hand results to a comparator. */
  async function both<T>(fn: (store: GraphStore) => Promise<T>): Promise<[T, T]> {
    return Promise.all([fn(sqlite), fn(spanner)]);
  }

  it('agrees on node and edge counts', async () => {
    const [a, b] = await both((s) => s.getNodeAndEdgeCount());
    expect(a.nodes).toBeGreaterThan(0);
    expect(b).toEqual(a);
  });

  it('agrees on getStats counts', async () => {
    const [a, b] = await both((s) => s.getStats());
    expect(b.nodeCount).toBe(a.nodeCount);
    expect(b.edgeCount).toBe(a.edgeCount);
    expect(b.fileCount).toBe(a.fileCount);
    expect(b.nodesByKind).toEqual(a.nodesByKind);
    expect(b.edgesByKind).toEqual(a.edgesByKind);
    expect(b.filesByLanguage).toEqual(a.filesByLanguage);
  });

  it('agrees on getNodeById / getNodesByIds', async () => {
    const workers = await sqlite.getNodesByName('WorkerService');
    expect(workers.length).toBeGreaterThan(0);
    const id = workers[0]!.id;
    const [a, b] = await both((s) => s.getNodeById(id));
    expect(b).toEqual(a);

    const allIds = (await sqlite.getNodesByKind('class')).map((n) => n.id);
    const [ma, mb] = await both((s) => s.getNodesByIds(allIds));
    expect([...mb.keys()].sort()).toEqual([...ma.keys()].sort());
    for (const [k, v] of ma) expect(mb.get(k)).toEqual(v);
  });

  it('agrees on name/kind/file lookups', async () => {
    for (const name of ['WorkerService', 'BaseService', 'helper', 'run', 'main']) {
      const [a, b] = await both((s) => s.getNodesByName(name));
      expect(nodeIds(b), `getNodesByName(${name})`).toEqual(nodeIds(a));
    }
    for (const kind of ['class', 'interface', 'function', 'method'] as const) {
      const [a, b] = await both((s) => s.getNodesByKind(kind));
      expect(nodeIds(b), `getNodesByKind(${kind})`).toEqual(nodeIds(a));
    }
    const [fa, fb] = await both((s) => s.getNodesByFile('src/worker.ts'));
    // getNodesByFile promises start_line order — compare ordered.
    expect(fb.map((n) => n.id)).toEqual(fa.map((n) => n.id));

    const [la, lb] = await both((s) => s.getNodesByLowerName('workerservice'));
    expect(nodeIds(lb)).toEqual(nodeIds(la));

    const [pa, pb] = await both((s) => s.getNodesByNamePrefix('Worker'));
    expect(nodeIds(pb)).toEqual(nodeIds(pa));
  });

  it('agrees on per-node edges and preserves kind-first adjacency order', async () => {
    const nodes = await sqlite.getNodesByKind('method');
    expect(nodes.length).toBeGreaterThan(0);
    for (const n of nodes) {
      const [oa, ob] = await both((s) => s.getOutgoingEdges(n.id));
      expect(sortedEdgeKeys(ob), `outgoing of ${n.qualifiedName}`).toEqual(sortedEdgeKeys(oa));
      // Contract: kind-ascending within a node's adjacency (both stores).
      for (const list of [oa, ob]) {
        const kinds = list.map((e) => e.kind as string);
        expect([...kinds].sort()).toEqual(kinds);
      }
      const [ia, ib] = await both((s) => s.getIncomingEdges(n.id));
      expect(sortedEdgeKeys(ib), `incoming of ${n.qualifiedName}`).toEqual(sortedEdgeKeys(ia));
    }
  });

  it('agrees on level-batched getEdgesForNodes in every direction', async () => {
    const ids = [...(await sqlite.getNodesByIds(
      (await sqlite.getNodesByKind('class')).map((n) => n.id)
    )).keys()];
    for (const dir of ['outgoing', 'incoming', 'both'] as const) {
      const [a, b] = await both((s) => s.getEdgesForNodes(ids, dir));
      expect(sortedEdgeKeys(b), `direction=${dir}`).toEqual(sortedEdgeKeys(a));
    }
    const kinds: Edge['kind'][] = ['calls', 'references', 'imports', 'instantiates'];
    const [ka, kb] = await both((s) => s.getEdgesForNodes(ids, 'both', kinds));
    expect(sortedEdgeKeys(kb)).toEqual(sortedEdgeKeys(ka));
  });

  it('agrees on findEdgesBetweenNodes', async () => {
    const all = await sqlite.getNodesByKind('method');
    const classes = await sqlite.getNodesByKind('class');
    const ids = [...all, ...classes].map((n) => n.id);
    const [a, b] = await both((s) => s.findEdgesBetweenNodes(ids));
    expect(sortedEdgeKeys(b)).toEqual(sortedEdgeKeys(a));
  });

  it('agrees on file queries and dependency projections', async () => {
    // Spanner stores integral timestamps (INT64); SQLite keeps fs.mtimeMs
    // fractions. Sync's freshness test floors mtimes anyway, so parity is
    // defined on the floored values.
    const normFile = (f: { modifiedAt: number; indexedAt: number } | null) =>
      f === null
        ? null
        : { ...f, modifiedAt: Math.trunc(f.modifiedAt), indexedAt: Math.trunc(f.indexedAt) };
    const [fa, fb] = await both((s) => s.getAllFiles());
    expect(fb.map(normFile)).toEqual(fa.map(normFile));
    const [pa, pb] = await both((s) => s.getAllFilePaths());
    expect(pb).toEqual(pa);
    const [ra, rb] = await both((s) => s.getFileByPath('src/worker.ts'));
    expect(normFile(rb)).toEqual(normFile(ra));
    for (const f of ['src/base.ts', 'src/worker.ts', 'src/main.ts']) {
      const [da, db2] = await both((s) => s.getDependentFilePaths(f));
      expect([...db2].sort(), `dependents of ${f}`).toEqual([...da].sort());
      const [ya, yb] = await both((s) => s.getDependencyFilePaths(f));
      expect([...yb].sort(), `dependencies of ${f}`).toEqual([...ya].sort());
    }
    const [na, nb] = await both((s) => s.getNodeNamesByFiles(['src/worker.ts', 'src/base.ts']));
    expect([...nb].sort()).toEqual([...na].sort());
  });

  it('agrees on metadata and misc lookups', async () => {
    const [ka, kb] = await both((s) => s.getMetadata('index_state'));
    expect(kb).toBe(ka);
    await spanner.setMetadata('parity_probe', 'ok');
    expect(await spanner.getMetadata('parity_probe')).toBe('ok');
    const [la, lb] = await both((s) => s.getLastIndexedAt());
    expect(lb).toBe(la === null ? null : Math.trunc(la));
    const [da, db2] = await both((s) => s.getDistinctNodeNames(50, 0));
    expect(db2).toEqual(da);
  });

  it('agrees on exact-name search (interim search surface)', async () => {
    const [a, b] = await both((s) => s.findNodesByExactName(['WorkerService', 'helper']));
    expect(nodeIds(b.map((r) => r.node))).toEqual(nodeIds(a.map((r) => r.node)));
    const [sa, sb] = await both((s) => s.findNodesByNameSubstring('Service', { limit: 20 }));
    expect(nodeIds(sb.map((r) => r.node))).toEqual(nodeIds(sa.map((r) => r.node)));
  });

  it('produces identical traversals: callers, callees, impact, BFS', async () => {
    const tSqlite = new GraphTraverser(sqlite);
    const tSpanner = new GraphTraverser(spanner);
    const run = (await sqlite.getNodesByName('run')).find((n) => n.kind === 'method');
    const helper = (await sqlite.getNodesByName('helper')).find((n) => n.kind === 'function');
    const base = (await sqlite.getNodesByName('BaseService'))[0];
    expect(run && helper && base).toBeTruthy();

    for (const [label, id] of [
      ['run', run!.id],
      ['helper', helper!.id],
      ['BaseService', base!.id],
    ] as const) {
      const [ca, cb] = await Promise.all([
        tSqlite.getCallers(id, 2),
        tSpanner.getCallers(id, 2),
      ]);
      const callerPick = (c: { node: Node; edge: Edge }) =>
        `${c.node.id}<-${c.edge.source}|${c.edge.kind}|${c.edge.provenance ?? ''}`;
      expect(cb.map(callerPick).sort(), `callers of ${label}`).toEqual(
        ca.map(callerPick).sort()
      );

      const [ea, eb] = await Promise.all([
        tSqlite.getCallees(id, 2),
        tSpanner.getCallees(id, 2),
      ]);
      const calleePick = (c: { node: Node; edge: Edge }) =>
        `${c.node.id}->${c.edge.target}|${c.edge.kind}|${c.edge.provenance ?? ''}`;
      expect(eb.map(calleePick).sort(), `callees of ${label}`).toEqual(
        ea.map(calleePick).sort()
      );

      const [ia, ib] = await Promise.all([
        tSqlite.getImpactRadius(id, 3),
        tSpanner.getImpactRadius(id, 3),
      ]);
      expect([...ib.nodes.keys()].sort(), `impact nodes of ${label}`).toEqual(
        [...ia.nodes.keys()].sort()
      );
      expect(sortedEdgeKeys(ib.edges), `impact edges of ${label}`).toEqual(
        sortedEdgeKeys(ia.edges)
      );

      const [ba, bb] = await Promise.all([
        tSqlite.traverseBFS(id, { direction: 'both', maxDepth: 3 }),
        tSpanner.traverseBFS(id, { direction: 'both', maxDepth: 3 }),
      ]);
      expect([...bb.nodes.keys()].sort(), `BFS nodes of ${label}`).toEqual(
        [...ba.nodes.keys()].sort()
      );
      expect(sortedEdgeKeys(bb.edges), `BFS edges of ${label}`).toEqual(sortedEdgeKeys(ba.edges));
    }
  }, 120_000);

  it('search: token and prefix queries surface the same symbols (SEARCH/SCORE port)', async () => {
    // Exact token: both tokenizers keep camelCase names as one lowercased
    // token, so 'WorkerService' matches via the fulltext leg in both.
    for (const q of ['WorkerService', 'workerservice', 'helper']) {
      const [a, b] = await both((s) => s.searchNodes(q, { limit: 20 }));
      expect(b.length, `results for ${q}`).toBeGreaterThan(0);
      // The TOP result — what agents act on — must agree.
      expect(b[0]!.node.id, `top result for ${q}`).toBe(a[0]!.node.id);
      // And every SQLite hit must be present in the Spanner set (Spanner's
      // n-gram substring leg may legitimately find a superset).
      const bIds = new Set(b.map((r) => r.node.id));
      for (const r of a) expect(bIds.has(r.node.id), `${q}: missing ${r.node.name}`).toBe(true);
    }
    // Prefix: FTS5 uses "work"*; Spanner covers it via the n-gram leg.
    const [pa, pb] = await both((s) => s.searchNodes('Work', { limit: 20 }));
    expect(pb.map((r) => r.node.name)).toContain('WorkerService');
    expect(pa.map((r) => r.node.name)).toContain('WorkerService');
    expect(pb[0]!.node.id).toBe(pa[0]!.node.id);
  });

  it('search: LIKE fallback (mid-name substring) and fuzzy fallback (typo) work', async () => {
    // 'orker' is a mid-name substring: FTS5 misses → SQLite LIKE stage;
    // Spanner's n-gram leg catches it in the fulltext stage. Both must
    // surface WorkerService.
    const [la, lb] = await both((s) => s.searchNodes('orker', { limit: 20 }));
    expect(la.map((r) => r.node.name)).toContain('WorkerService');
    expect(lb.map((r) => r.node.name)).toContain('WorkerService');

    // 'helprr' → 'helper' at edit distance 1: the fuzzy fallback on both.
    const [fa, fb] = await both((s) => s.searchNodes('helprr', { limit: 20 }));
    expect(fa.map((r) => r.node.name)).toContain('helper');
    expect(fb.map((r) => r.node.name)).toContain('helper');
  });

  it('search: field filters (kind:, path:) apply on both backends', async () => {
    const [ka, kb] = await both((s) => s.searchNodes('kind:class', { limit: 50 }));
    expect(nodeIds(kb.map((r) => r.node))).toEqual(nodeIds(ka.map((r) => r.node)));
    for (const r of kb) expect(r.node.kind).toBe('class');

    const [qa, qb] = await both((s) => s.searchNodes('run path:worker', { limit: 50 }));
    for (const r of [...qa, ...qb]) expect(r.node.filePath).toContain('worker');
    expect(qb[0]!.node.id).toBe(qa[0]!.node.id);
    // Documented divergence: FTS5's prefix wildcard spans every column, so
    // SQLite can pull in import/export nodes via prefix hits in their
    // SIGNATURE; Spanner's n-gram prefix leg covers the name column only.
    // The contract is: every non-import/export SQLite hit appears on Spanner.
    const spannerIds = new Set(qb.map((r) => r.node.id));
    for (const r of qa) {
      if (r.node.kind === 'import' || r.node.kind === 'export') continue;
      expect(spannerIds.has(r.node.id), `missing ${r.node.qualifiedName}`).toBe(true);
    }
  });

  it('writes the segment vocabulary through the store path', async () => {
    const [a, b] = await both((s) => s.getSegmentNameCounts(['worker', 'service', 'helper']));
    expect(Object.fromEntries(b)).toEqual(Object.fromEntries(a));
    const [na, nb] = await both((s) => s.getNamesForSegment('service', 10));
    expect([...nb].sort()).toEqual([...na].sort());
  });

  it('supports the unresolved-ref lifecycle (insert → read → fail → delete)', async () => {
    const mkRef = (name: string, line: number) => ({
      fromNodeId: fixture.bundles[0]!.nodes[0]!.id,
      referenceName: name,
      referenceKind: 'call' as const,
      line,
      column: 1,
      filePath: 'src/base.ts',
      language: 'typescript' as const,
    });
    const probeBundle = {
      ...fixture.bundles[0]!,
      refs: [mkRef('util.doThing', 3), mkRef('other', 4)] as never[],
    };
    await spanner.storeFileBundles([probeBundle]);

    const pending = await spanner.getUnresolvedRefs();
    expect(pending.length).toBe(2);
    expect(pending[0]!.seq).toBeLessThan(pending[1]!.seq); // insertion order

    const dotted = pending.find((r) => r.referenceName === 'util.doThing')!;
    await spanner.markRefsFailedByIds([{ refId: dotted.refId, referenceName: dotted.referenceName }]);
    // Parked refs leave the pending queue; name_tail carries the last segment.
    const stillPending = await spanner.getUnresolvedRefs();
    expect(stillPending.map((r) => r.referenceName)).toEqual(['other']);
    const [tail] = await (spanner as unknown as {
      q<T>(sql: string): Promise<T[]>;
    }).q<{ name_tail: string; failed_tail: string }>(
      "SELECT name_tail, failed_tail FROM unresolved_refs WHERE status = 'failed'"
    );
    expect(tail?.name_tail).toBe('doThing');
    expect(tail?.failed_tail).toBe('doThing'); // the generated NULL_FILTERED index column

    await spanner.deleteRefsByIds([dotted.refId, stillPending[0]!.refId]);
    expect(await spanner.getUnresolvedReferencesCount()).toBe(0);
  });

  it('delete-by-file cascades outgoing edges, cleans incoming ones, and re-indexing restores parity', async () => {
    const workerNodes = fixture.bundles.find((b) => b.file.path === 'src/worker.ts')!.nodes;
    const workerIds = new Set(workerNodes.map((n) => n.id));
    // Sanity: main.ts really does point INTO worker.ts (the cross-file
    // incoming edges the cascade can't cover).
    const incomingFromOutside = fixture.allEdges.filter(
      (e) => workerIds.has(e.target) && !workerIds.has(e.source)
    );
    expect(incomingFromOutside.length).toBeGreaterThan(0);

    await spanner.deleteFiles(['src/worker.ts']);

    expect(await spanner.getNodesByFile('src/worker.ts')).toEqual([]);
    expect(await spanner.getFileByPath('src/worker.ts')).toBeNull();
    // No edge in the database may touch a deleted node, in either direction.
    const survivors = await spanner.getEdgesForNodes([...workerIds], 'both');
    expect(survivors).toEqual([]);
    // The rest of the graph is intact.
    expect((await spanner.getNodesByFile('src/main.ts')).length).toBeGreaterThan(0);

    // "Re-index": store the worker bundle again, then re-add the cross-file
    // edges other files own INTO worker (their bundles would re-emit them via
    // resolution — insertEdges is that persist path).
    const workerBundle = fixture.bundles.find((b) => b.file.path === 'src/worker.ts')!;
    await spanner.storeFileBundles([{ ...workerBundle, refs: [] as never[] }]);
    // insertEdges requires the denormalized source file (NOT NULL on the
    // Spanner edges row) — the real restore path carries it from its local
    // join; here we map it from the fixture's own bundles.
    const fileOf = new Map(fixture.bundles.flatMap((b) => b.nodes.map((n) => [n.id, b.file.path] as const)));
    const restored = await spanner.insertEdges(
      incomingFromOutside.map((e) => ({ ...e, sourceFilePath: fileOf.get(e.source)! }))
    );
    expect(restored).toBe(incomingFromOutside.length);

    // Full parity with SQLite again — counts and the complete edge set.
    const [a, b] = await both((s) => s.getNodeAndEdgeCount());
    expect(b).toEqual(a);
    const ids = [...fixture.nodeById.keys()];
    const [ea, eb] = await both((s) => s.getEdgesForNodes(ids, 'outgoing'));
    expect(sortedEdgeKeys(eb)).toEqual(sortedEdgeKeys(ea));
  }, 120_000);
});
