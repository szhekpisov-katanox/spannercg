/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Request-scoped batching + coalescing layer over a remote GraphStore
 * (spanner-backend.md §10.1).
 *
 * The problem it solves, measured on a real attach-mode explore: 350 RPCs,
 * of which 192 were `nodes WHERE id IN UNNEST(...)` and 106 were per-node
 * edge fetches — N+1 patterns from ~40 render/traversal call sites written
 * for microsecond-local SQLite. Rewriting every call site is invasive and
 * fragile (every future upstream feature reintroduces the pattern); doing it
 * at the STORE SEAM fixes them all at once and stays invisible to callers.
 *
 * Three mechanisms, all preserving exact per-call results:
 *
 * 1. **Micro-batching.** Node/edge lookups issued in the same event-loop
 *    tick (or within a tiny window) are merged into ONE query with a union
 *    key set; each caller gets exactly the rows it asked for. Sequential
 *    `await`s in a loop don't coalesce by themselves — but any `Promise.all`
 *    fan-out, and every independent branch of explore, does.
 * 2. **Request-scoped memo.** A node/edge fetched once is not fetched again
 *    for the life of the request. The graph is immutable between pushes, so
 *    this is safe by the same invariant the mirror relies on — but bounded
 *    to one tool call instead of the whole process.
 * 3. **Adjacency promotion.** A per-node `getOutgoingEdges(id)` is served
 *    from a batched `getEdgesForNodes` result when one is already in flight
 *    or memoized, so the 43-call render loop collapses into one query.
 *
 * Everything else delegates straight through.
 */

import { Node, Edge, EdgeKind, FileRecord } from '../types';
import type { GraphStore } from './driver';
import { compareEdgesCanonical } from './driver';

/**
 * How long to hold a batch open before flushing (ms).
 *
 * Sizing: a SEQUENTIAL `await` loop cannot coalesce within one tick — each
 * iteration awaits before the next call is made — so a same-tick-only window
 * degenerates to one RPC per iteration (measured: 87 flushes holding 1-2 ids
 * each). Holding the batch a few ms lets the *other* concurrent branches of
 * explore contribute their ids, and — critically — the LOOKAHEAD flush below
 * keeps a sequential loop's own successive calls in one batch: after a flush
 * resolves, the next iteration's call opens a new batch that waits again.
 * The window is pure added latency ONLY when nothing else is in flight, and
 * it is bounded per request.
 */
const BATCH_WINDOW_MS = Number(process.env.SPANNERCG_BATCH_WINDOW_MS ?? 6);

interface PendingNodeBatch {
  ids: Set<string>;
  waiters: Array<{ ids: readonly string[]; resolve: (m: Map<string, Node>) => void; reject: (e: unknown) => void }>;
  timer: NodeJS.Timeout | null;
}

interface PendingEdgeBatch {
  ids: Set<string>;
  waiters: Array<{
    ids: readonly string[];
    direction: 'outgoing' | 'incoming';
    kinds?: EdgeKind[];
    resolve: (e: Edge[]) => void;
    reject: (e: unknown) => void;
  }>;
  timer: NodeJS.Timeout | null;
}

export class BatchingStore implements GraphStore {
  private nodeMemo = new Map<string, Node>();
  private outMemo = new Map<string, Edge[]>();
  private incMemo = new Map<string, Edge[]>();
  /** path -> record (null = known-absent), request-scoped. */
  private fileMemo = new Map<string, FileRecord | null>();
  private contentMemo = new Map<string, string | null>();
  private nodeBatch: PendingNodeBatch | null = null;
  private edgeBatch: { outgoing: PendingEdgeBatch | null; incoming: PendingEdgeBatch | null } = {
    outgoing: null,
    incoming: null,
  };

  constructor(private readonly inner: GraphStore) {}

  /** Wrap a store for one request; the memo dies with the wrapper. */
  static forRequest(inner: GraphStore): BatchingStore {
    return new BatchingStore(inner);
  }

  /**
   * Reset the SEARCH memo at the start of each tool request.
   *
   * Node/edge/file memos hold immutable ROWS served in canonical order, so
   * cross-request reuse is provably output-neutral. Search results are also
   * deterministic per (query, options) — but holding them across requests
   * measurably flipped a later explore's output (a warm-search + warm-graph
   * timing interaction changed one entry at a score tie; same query cold was
   * byte-identical to SQLite). Since the search shim answers locally in
   * ~milliseconds, cross-request search memoization saves nothing — drop it
   * per request and keep WITHIN-request sharing (which findAllSymbols'
   * multi-warm relies on).
   */
  beginRequest(): void {
    this.searchMemo.clear();
  }

  /**
   * Load a CLOSED working subgraph into the request memo in a handful of
   * queries, so every downstream traversal/render read is a memory hit.
   *
   * This is the answer to the N+1 pattern at its root: instead of ~150
   * individual round trips discovered one node at a time, one prefetch pulls
   * the neighborhood the request will actually touch:
   *   1 GQL wave (6 legs, all anchors via UNNEST) -> closure ids
   *   1 query  -> every node record
   *   2 queries -> every outgoing + incoming edge of those nodes
   * After this, `getNodeById` / `getNodesByIds` / `get*Edges` for anything in
   * the closure answer from memory. Anything OUTSIDE still falls through to
   * the normal batched path, so correctness never depends on the prefetch
   * being complete.
   *
   * Returns the closure size (0 when the store has no GQL ops).
   */
  async prefetchClosure(anchorIds: string[]): Promise<number> {
    const inner = this.inner as unknown as {
      gqlNeighborhoodIdsMulti?: (ids: string[]) => Promise<string[]>;
      closurePrefetchUnprofitable?: boolean;
    };
    if (typeof inner.gqlNeighborhoodIdsMulti !== 'function' || anchorIds.length === 0) return 0;
    // OVERFLOW LATCH. The size gate below rejects a too-large closure — but by
    // then the 6-leg neighbourhood query has already run and its whole result
    // is thrown away (measured on excalidraw: 2,649 ids returned against a
    // 1,200 cap, ~250ms wall and ~875ms of server CPU spent per explore for
    // nothing). On a dense repo that verdict is a property of the GRAPH, not of
    // one query, and the graph is immutable between pushes — so once a closure
    // overflows, stop paying to re-learn it. The flag lives on the inner
    // (per-process) store, not this per-request wrapper, and a push reopens the
    // store, which clears it.
    if (inner.closurePrefetchUnprofitable) return 0;
    // PREEMPTIVE gate: on a big graph the 2-hop closure of ANY anchor set
    // overflows the size cap with certainty (a 10.9k-node repo already
    // did), so the probe is a pure loss there — and worse than a loss on
    // mega-hub graphs, where its incoming trail-enumeration legs measured
    // 45+ minutes server-side before the per-RPC deadline existed. One
    // cached COUNT decides; small repos keep the working prefetch.
    try {
      const statsSrc = this.inner as unknown as { getStats?: () => Promise<{ nodeCount: number }> };
      if (typeof statsSrc.getStats === 'function') {
        const { nodeCount } = await statsSrc.getStats();
        if (nodeCount > 25_000) {
          inner.closurePrefetchUnprofitable = true;
          return 0;
        }
      }
    } catch { /* stats unavailable — fall through to the probe */ }
    const fresh = anchorIds.filter((id) => !this.nodeMemo.has(id) || !this.outMemo.has(id));
    if (fresh.length === 0) return 0;
    let ids: string[];
    try {
      ids = await this.gqlNeighborhoodIdsMulti(anchorIds);
    } catch {
      return 0; // prefetch is an optimization; never fail the request for it
    }
    // SIZE GATE (measured): on a dense app the 2-hop closure of a handful of
    // entry points is most of the graph, and hydrating it costs mirror-scale
    // transfer PER REQUEST — strictly worse than fetching on demand. Prefetch
    // only when the closure is small enough to be a win.
    const cap = Number(process.env.SPANNERCG_PREFETCH_MAX_NODES ?? 1200);
    if (ids.length > cap) {
      inner.closurePrefetchUnprofitable = true;
      return 0;
    }
    if (ids.length === 0) return 0;
    const [nodes, outEdges, incEdges] = await Promise.all([
      this.inner.getNodesByIds(ids),
      this.inner.getEdgesForNodes(ids, 'outgoing'),
      this.inner.getEdgesForNodes(ids, 'incoming'),
    ]);
    for (const [id, n] of nodes) this.nodeMemo.set(id, n);
    // Mark every prefetched id as fully known in BOTH directions, so a later
    // adjacency read is a hit even when the node has no edges.
    for (const id of ids) {
      if (!this.outMemo.has(id)) this.outMemo.set(id, []);
      if (!this.incMemo.has(id)) this.incMemo.set(id, []);
    }
    for (const e of outEdges) this.outMemo.get(e.source)?.push(e);
    for (const e of incEdges) this.incMemo.get(e.target)?.push(e);
    // Preserve the CANONICAL adjacency order the traverser depends on.
    for (const list of this.outMemo.values()) list.sort((a, b) => compareEdgesCanonical(a, b, 'target'));
    for (const list of this.incMemo.values()) list.sort((a, b) => compareEdgesCanonical(a, b, 'source'));
    return ids.length;
  }

  // --- node batching -------------------------------------------------------

  private flushNodes(): void {
    const batch = this.nodeBatch;
    if (!batch) return;
    this.nodeBatch = null;
    if (batch.timer) clearTimeout(batch.timer);
    const ids = [...batch.ids];
    const settle = (fetched: Map<string, Node>, err: unknown) => {
      for (const w of batch.waiters) {
        if (err) {
          w.reject(err);
          continue;
        }
        const out = new Map<string, Node>();
        for (const id of w.ids) {
          const n = fetched.get(id) ?? this.nodeMemo.get(id);
          if (n) out.set(id, n);
        }
        w.resolve(out);
      }
    };
    this.inner
      .getNodesByIds(ids)
      .then((m) => {
        for (const [id, n] of m) this.nodeMemo.set(id, n);
        settle(m, null);
      })
      .catch((e) => settle(new Map(), e));
  }

  async getNodesByIds(ids: readonly string[]): Promise<Map<string, Node>> {
    const hits = new Map<string, Node>();
    const misses: string[] = [];
    for (const id of ids) {
      const hit = this.nodeMemo.get(id);
      if (hit) hits.set(id, hit);
      else misses.push(id);
    }

    let fetched: Map<string, Node> | null = null;
    if (misses.length > 0) {
      fetched = await new Promise<Map<string, Node>>((resolve, reject) => {
        if (!this.nodeBatch) {
          this.nodeBatch = { ids: new Set(), waiters: [], timer: null };
          this.nodeBatch.timer = setTimeout(() => this.flushNodes(), BATCH_WINDOW_MS);
        }
        for (const id of misses) this.nodeBatch.ids.add(id);
        this.nodeBatch.waiters.push({ ids: misses, resolve, reject });
      });
    }
    // CONTRACT (matches both backends' getNodesByIds): iteration order is
    // the REQUESTED-ids order regardless of memo state. "Hits first, misses
    // appended" leaked fetch HISTORY into the result's order — and through
    // Map-iterating consumers, into tool output (measured: the same explore
    // returned different text after an unrelated query warmed the memo).
    const out = new Map<string, Node>();
    for (const id of ids) {
      if (out.has(id)) continue;
      const n = hits.get(id) ?? fetched?.get(id);
      if (n) out.set(id, n);
    }
    return out;
  }

  async getNodeById(id: string): Promise<Node | null> {
    const hit = this.nodeMemo.get(id);
    if (hit) return hit;
    const m = await this.getNodesByIds([id]);
    return m.get(id) ?? null;
  }

  // --- edge batching -------------------------------------------------------

  private memoFor(direction: 'outgoing' | 'incoming'): Map<string, Edge[]> {
    return direction === 'outgoing' ? this.outMemo : this.incMemo;
  }

  private keyOf(e: Edge, direction: 'outgoing' | 'incoming'): string {
    return direction === 'outgoing' ? e.source : e.target;
  }

  private flushEdges(direction: 'outgoing' | 'incoming'): void {
    const batch = this.edgeBatch[direction];
    if (!batch) return;
    this.edgeBatch[direction] = null;
    if (batch.timer) clearTimeout(batch.timer);
    const ids = [...batch.ids];
    const memo = this.memoFor(direction);
    const settle = (err: unknown) => {
      for (const w of batch.waiters) {
        if (err) {
          w.reject(err);
          continue;
        }
        const out: Edge[] = [];
        for (const id of w.ids) {
          const list = memo.get(id) ?? [];
          for (const e of list) {
            if (!w.kinds || w.kinds.length === 0 || w.kinds.includes(e.kind)) out.push(e);
          }
        }
        w.resolve(out);
      }
    };
    // Fetch UNFILTERED so one batch serves every kind-filter variant.
    this.inner
      .getEdgesForNodes(ids, direction)
      .then((edges) => {
        for (const id of ids) if (!memo.has(id)) memo.set(id, []);
        for (const e of edges) {
          const k = this.keyOf(e, direction);
          const list = memo.get(k);
          if (list) list.push(e);
        }
        settle(null);
      })
      .catch((e) => settle(e));
  }

  private async edgesFor(
    ids: readonly string[],
    direction: 'outgoing' | 'incoming',
    kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    const memo = this.memoFor(direction);
    const misses = [...new Set(ids)].filter((id) => !memo.has(id));
    if (misses.length === 0) {
      const out: Edge[] = [];
      for (const id of ids) {
        for (const e of memo.get(id) ?? []) {
          if (!kinds || kinds.length === 0 || kinds.includes(e.kind)) out.push(e);
        }
      }
      return out;
    }
    return new Promise<Edge[]>((resolve, reject) => {
      let batch = this.edgeBatch[direction];
      if (!batch) {
        batch = { ids: new Set(), waiters: [], timer: null };
        this.edgeBatch[direction] = batch;
        batch.timer = setTimeout(() => this.flushEdges(direction), BATCH_WINDOW_MS);
      }
      for (const id of misses) batch.ids.add(id);
      batch.waiters.push({ ids: [...ids], direction, kinds, resolve, reject });
    });
  }

  async getOutgoingEdges(sourceId: string, kinds?: EdgeKind[], provenance?: string): Promise<Edge[]> {
    const edges = await this.edgesFor([sourceId], 'outgoing', kinds);
    return provenance ? edges.filter((e) => e.provenance === provenance) : edges;
  }

  async getIncomingEdges(targetId: string, kinds?: EdgeKind[]): Promise<Edge[]> {
    return this.edgesFor([targetId], 'incoming', kinds);
  }

  async getEdgesForNodes(
    nodeIds: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<Edge[]> {
    if (direction === 'both') {
      const [o, i] = await Promise.all([
        this.edgesFor(nodeIds, 'outgoing', kinds),
        this.edgesFor(nodeIds, 'incoming', kinds),
      ]);
      return [...o, ...i];
    }
    return this.edgesFor(nodeIds, direction, kinds);
  }

  // --- GQL ops: delegated so callers that feature-detect them (and the
  // prefetch above) work through the wrapper. Graph queries return ids/paths,
  // not row snapshots, so they need no memo. ---

  /** Call a GQL op on the inner store, BOUND (an unbound extraction loses
   *  `this` and the inner store's own query helper). */
  private gqlCall<R>(name: string, ...args: unknown[]): Promise<R> {
    const inner = this.inner as unknown as Record<string, ((...a: unknown[]) => Promise<R>) | undefined>;
    const fn = inner[name];
    if (typeof fn !== 'function') {
      return Promise.reject(new Error(`store has no GQL op "${name}"`));
    }
    return fn.apply(this.inner, args);
  }
  gqlNeighborhoodIds(id: string): Promise<string[]> {
    return this.gqlCall<string[]>('gqlNeighborhoodIds', id);
  }
  gqlNeighborhoodIdsMulti(ids: string[]): Promise<string[]> {
    return this.gqlCall<string[]>('gqlNeighborhoodIdsMulti', ids);
  }
  gqlFlowWitnesses(seedId: string, sinkIds: string[]): Promise<unknown> {
    return this.gqlCall<unknown>('gqlFlowWitnesses', seedId, sinkIds);
  }
  gqlFlowWitnessesMulti(seedIds: string[], sinkIds: string[]): Promise<unknown> {
    return this.gqlCall<unknown>('gqlFlowWitnessesMulti', seedIds, sinkIds);
  }
  gqlDirectedClosureIds(id: string, dir: string, kinds: EdgeKind[], depth: number): Promise<string[]> {
    return this.gqlCall<string[]>('gqlDirectedClosureIds', id, dir, kinds, depth);
  }
  gqlHeuristicTouchIds(ids: string[]): Promise<Set<string>> {
    return this.gqlCall<Set<string>>('gqlHeuristicTouchIds', ids);
  }
  gqlSupertypeImplCounts(ids: string[]): Promise<unknown> {
    return this.gqlCall<unknown>('gqlSupertypeImplCounts', ids);
  }
  gqlImplementerCounts(ids: string[]): Promise<Map<string, number>> {
    return this.gqlCall<Map<string, number>>('gqlImplementerCounts', ids);
  }
  gqlSynthEdges(ids: string[], limit?: number): Promise<unknown> {
    return this.gqlCall<unknown>('gqlSynthEdges', ids, limit);
  }
  /**
   * A frontier's adjacency AND its neighbour node records in one round trip
   * per direction, feeding BOTH memos so the results are indistinguishable
   * from having called `getEdgesForNodes` + `getNodesByIds` separately.
   *
   * Returns null when the inner store can't do the fused read, so callers
   * fall back to the two-call path rather than reimplementing it.
   */
  async fetchAdjacencyWithNodes(
    ids: readonly string[],
    direction: 'outgoing' | 'incoming' | 'both',
    kinds?: EdgeKind[]
  ): Promise<{ edges: Edge[]; nodes: Map<string, Node> } | null> {
    const inner = this.inner as unknown as {
      getEdgesAndNeighbors?: (
        i: readonly string[],
        d: 'outgoing' | 'incoming' | 'both',
        k?: EdgeKind[]
      ) => Promise<{ edges: Edge[]; nodes: Map<string, Node> }>;
    };
    if (typeof inner.getEdgesAndNeighbors !== 'function' || ids.length === 0) return null;
    // A kind-FILTERED read must not populate the unfiltered edge memo (a later
    // unfiltered request would then be served a subset). Only memoize edges
    // when we fetched them all; node records are unconditionally safe.
    const unfiltered = !kinds || kinds.length === 0;

    // One leg per direction, memoized independently. `both` must NOT be
    // memoized as a single blob: an edge whose source AND target are both in
    // the frontier is returned once per leg, and folding the merged list into
    // each memo would record it twice on the same node's list.
    const runLeg = async (d: 'outgoing' | 'incoming') => {
      const r = await inner.getEdgesAndNeighbors!.call(this.inner, ids, d, kinds);
      for (const [id, n] of r.nodes) if (!this.nodeMemo.has(id)) this.nodeMemo.set(id, n);
      if (unfiltered) {
        const memo = this.memoFor(d);
        for (const id of ids) if (!memo.has(id)) memo.set(id, []);
        for (const e of r.edges) memo.get(d === 'outgoing' ? e.source : e.target)?.push(e);
      }
      return r;
    };

    if (direction !== 'both') return runLeg(direction);
    const [o, i] = await Promise.all([runLeg('outgoing'), runLeg('incoming')]);
    const nodes = new Map(o.nodes);
    for (const [id, n] of i.nodes) if (!nodes.has(id)) nodes.set(id, n);
    // Concatenation order matches getEdgesForNodes('both'): outgoing then incoming.
    return { edges: [...o.edges, ...i.edges], nodes };
  }

  /** Multi-term full-text search in one round trip (falls back to
   *  independent parallel searches when the inner store lacks it). */
  searchNodesMulti(
    queries: string[],
    options?: Parameters<GraphStore['searchNodes']>[1]
  ): Promise<Map<string, Awaited<ReturnType<GraphStore['searchNodes']>>>> {
    const inner = this.inner as unknown as {
      searchNodesMulti?: (q: string[], o?: unknown) => Promise<Map<string, Awaited<ReturnType<GraphStore['searchNodes']>>>>;
    };
    if (typeof inner.searchNodesMulti === 'function') {
      // Serve already-memoized terms locally; only ask for the rest.
      const optKey = JSON.stringify(options ?? {});
      const missing = queries.filter((q) => !this.searchMemo.has(`s:${q}:${optKey}`));
      if (missing.length === 0) {
        return Promise.all(
          queries.map((q) => this.searchMemo.get(`s:${q}:${optKey}`) as Promise<Awaited<ReturnType<GraphStore['searchNodes']>>>)
        ).then((lists) => new Map(queries.map((q, i) => [q, lists[i]!])));
      }
      const p = inner.searchNodesMulti.call(this.inner, missing, options);
      for (const q of missing) {
        this.searchMemo.set(
          `s:${q}:${optKey}`,
          p.then((grouped) => grouped.get(q) ?? [])
        );
      }
      return p.then(async (grouped) => {
        const out = new Map(grouped);
        for (const q of queries) {
          if (!out.has(q)) {
            out.set(q, (await this.searchMemo.get(`s:${q}:${optKey}`)) as Awaited<ReturnType<GraphStore['searchNodes']>>);
          }
        }
        return out;
      });
    }
    return Promise.all(queries.map((q) => this.inner.searchNodes(q, options))).then(
      (lists) => new Map(queries.map((q, i) => [q, lists[i]!]))
    );
  }
  /** Multi-substring lookup in one round trip, delegated when available. */
  findNodesByNameSubstringMulti(
    substrings: string[],
    options?: Parameters<GraphStore['findNodesByNameSubstring']>[1]
  ): Promise<Map<string, Awaited<ReturnType<GraphStore['findNodesByNameSubstring']>>>> {
    const inner = this.inner as unknown as {
      findNodesByNameSubstringMulti?: (s: string[], o?: unknown) => Promise<Map<string, Awaited<ReturnType<GraphStore['findNodesByNameSubstring']>>>>;
    };
    if (typeof inner.findNodesByNameSubstringMulti === 'function') {
      return inner.findNodesByNameSubstringMulti.call(this.inner, substrings, options);
    }
    return Promise.all(substrings.map((x) => this.inner.findNodesByNameSubstring(x, options))).then(
      (lists) => new Map(substrings.map((x, i) => [x, lists[i]!]))
    );
  }

  /** Plural exact-name lookup, delegated when available. */
  getNodesByNames(names: string[]): Promise<Map<string, Node[]>> {
    const inner = this.inner as unknown as {
      getNodesByNames?: (n: string[]) => Promise<Map<string, Node[]>>;
    };
    if (typeof inner.getNodesByNames === 'function') {
      return inner.getNodesByNames.call(this.inner, names);
    }
    return Promise.all(names.map((n) => this.inner.getNodesByName(n))).then(
      (lists) => new Map(names.map((n, i) => [n, lists[i]!]))
    );
  }

  // --- everything else delegates ------------------------------------------

  getNodesByFile(...a: Parameters<GraphStore['getNodesByFile']>) { return this.inner.getNodesByFile(...a); }
  /** Nodes of many files in one query (see SpannerStore.getNodesByFilePaths). */
  async getNodesByFilePaths(paths: string[]): Promise<Node[]> {
    const inner = this.inner as unknown as { getNodesByFilePaths?: (p: string[]) => Promise<Node[]> };
    if (typeof inner.getNodesByFilePaths === 'function') return inner.getNodesByFilePaths.call(this.inner, paths);
    return (await Promise.all(paths.map((p) => this.inner.getNodesByFile(p)))).flat();
  }
  getNodesByKind(...a: Parameters<GraphStore['getNodesByKind']>) { return this.inner.getNodesByKind(...a); }

  // --- name-lookup batching: symbol resolution issues one lookup PER TOKEN
  // (findAllSymbols, tier seeding, the flow's named set). Fired concurrently
  // they coalesce here into a single `name IN UNNEST(...)` query. ---

  private nameBatch: {
    names: Set<string>;
    waiters: Array<{ name: string; resolve: (n: Node[]) => void; reject: (e: unknown) => void }>;
    timer: NodeJS.Timeout | null;
  } | null = null;
  private nameMemo = new Map<string, Node[]>();

  private flushNames(): void {
    const batch = this.nameBatch;
    if (!batch) return;
    this.nameBatch = null;
    if (batch.timer) clearTimeout(batch.timer);
    const names = [...batch.names];
    const plural = (this.inner as unknown as {
      getNodesByNames?: (n: string[]) => Promise<Map<string, Node[]>>;
    }).getNodesByNames;
    const fetch = plural
      ? plural.call(this.inner, names)
      : Promise.all(names.map((n) => this.inner.getNodesByName(n))).then(
          (lists) => new Map(names.map((n, i) => [n, lists[i]!]))
        );
    fetch
      .then((grouped) => {
        for (const [n, list] of grouped) this.nameMemo.set(n, list);
        for (const w of batch.waiters) w.resolve(this.nameMemo.get(w.name) ?? []);
      })
      .catch((e) => {
        for (const w of batch.waiters) w.reject(e);
      });
  }

  async getNodesByName(name: string): Promise<Node[]> {
    const hit = this.nameMemo.get(name);
    if (hit) return [...hit];
    return new Promise<Node[]>((resolve, reject) => {
      if (!this.nameBatch) {
        this.nameBatch = { names: new Set(), waiters: [], timer: null };
        this.nameBatch.timer = setTimeout(() => this.flushNames(), BATCH_WINDOW_MS);
      }
      this.nameBatch.names.add(name);
      this.nameBatch.waiters.push({ name, resolve, reject });
    });
  }
  getNodesByNamePrefix(...a: Parameters<GraphStore['getNodesByNamePrefix']>) { return this.inner.getNodesByNamePrefix(...a); }
  getNodesByLowerName(...a: Parameters<GraphStore['getNodesByLowerName']>) { return this.inner.getNodesByLowerName(...a); }
  getNodesByQualifiedNameExact(...a: Parameters<GraphStore['getNodesByQualifiedNameExact']>) { return this.inner.getNodesByQualifiedNameExact(...a); }
  findEdgesBetweenNodes(...a: Parameters<GraphStore['findEdgesBetweenNodes']>) { return this.inner.findEdgesBetweenNodes(...a); }
  // --- search memo: explore issues the SAME search from several stages
  // (symbol resolution, term search, tier seeding). Within one request the
  // graph is immutable, so identical (query, options) pairs are served once. ---

  private searchMemo = new Map<string, Promise<unknown>>();

  private memoized<T>(key: string, run: () => Promise<T>): Promise<T> {
    const hit = this.searchMemo.get(key) as Promise<T> | undefined;
    if (hit) return hit;
    const p = run().catch((e) => {
      this.searchMemo.delete(key); // never memoize a failure
      throw e;
    });
    this.searchMemo.set(key, p);
    return p;
  }

  searchNodes(...a: Parameters<GraphStore['searchNodes']>) {
    return this.memoized(`s:${a[0]}:${JSON.stringify(a[1] ?? {})}`, () => this.inner.searchNodes(...a));
  }
  findNodesByExactName(...a: Parameters<GraphStore['findNodesByExactName']>) {
    return this.memoized(`e:${a[0].join('\u0000')}:${JSON.stringify(a[1] ?? {})}`, () =>
      this.inner.findNodesByExactName(...a)
    );
  }
  findNodesByNameSubstring(...a: Parameters<GraphStore['findNodesByNameSubstring']>) {
    return this.memoized(`u:${a[0]}:${JSON.stringify(a[1] ?? {})}`, () =>
      this.inner.findNodesByNameSubstring(...a)
    );
  }
  /**
   * File records for the render pass. The drift check (#1474) runs per
   * rendered file, so a response showing N files issued N `path = @p` round
   * trips; `prefetchFiles` collapses them into one `IN UNNEST` and every
   * later `getFileByPath` reads from this memo. Absent paths memoize as null
   * so a miss doesn't fall back to a per-path query.
   */
  async prefetchFiles(paths: readonly string[]): Promise<void> {
    const wanted = [...new Set(paths)].filter((p) => !this.fileMemo.has(p));
    if (wanted.length === 0) return;
    const inner = this.inner as unknown as {
      getFilesByPaths?: (p: readonly string[]) => Promise<Map<string, FileRecord>>;
    };
    if (typeof inner.getFilesByPaths !== 'function') return;
    try {
      const found = await inner.getFilesByPaths.call(this.inner, wanted);
      for (const p of wanted) this.fileMemo.set(p, found.get(p) ?? null);
    } catch {
      // Optimization only — leave the memo cold and let the per-path reads run.
    }
  }

  async getFileByPath(...a: Parameters<GraphStore['getFileByPath']>) {
    const hit = this.fileMemo.get(a[0]);
    if (hit !== undefined) return hit;
    const rec = await this.inner.getFileByPath(...a);
    this.fileMemo.set(a[0], rec);
    return rec;
  }

  /**
   * Stored source bodies (E3 / task #54). Passthrough to the inner store with
   * a per-request memo: a response renders each file's body once, but explore
   * reads bodies from more than one section, so one batched fetch feeds all.
   * Inner stores without the method (local SQLite) return an empty map — the
   * SourceProvider then falls back to local disk.
   */
  async getFileContents(paths: readonly string[]): Promise<Map<string, string>> {
    const inner = this.inner as unknown as {
      getFileContents?: (p: readonly string[]) => Promise<Map<string, string>>;
    };
    if (typeof inner.getFileContents !== 'function') return new Map();
    const wanted = [...new Set(paths)].filter((p) => !this.contentMemo.has(p));
    if (wanted.length > 0) {
      try {
        const found = await inner.getFileContents.call(this.inner, wanted);
        for (const p of wanted) this.contentMemo.set(p, found.get(p) ?? null);
      } catch {
        for (const p of wanted) this.contentMemo.set(p, null); // old DB / transient → treat as no stored body
      }
    }
    const out = new Map<string, string>();
    for (const p of new Set(paths)) {
      const v = this.contentMemo.get(p);
      if (typeof v === 'string') out.set(p, v);
    }
    return out;
  }
  getAllFiles(...a: Parameters<GraphStore['getAllFiles']>) { return this.inner.getAllFiles(...a); }
  getAllFilePaths(...a: Parameters<GraphStore['getAllFilePaths']>) { return this.inner.getAllFilePaths(...a); }
  getDependentFilePaths(...a: Parameters<GraphStore['getDependentFilePaths']>) { return this.inner.getDependentFilePaths(...a); }
  getDependencyFilePaths(...a: Parameters<GraphStore['getDependencyFilePaths']>) { return this.inner.getDependencyFilePaths(...a); }
  getNodeNamesByFiles(...a: Parameters<GraphStore['getNodeNamesByFiles']>) { return this.inner.getNodeNamesByFiles(...a); }
  /** Inverted token->files lookup (see SpannerStore.getFilesContainingLowerNames). */
  getFilesContainingLowerNames(names: string[]): Promise<Map<string, Set<string>>> {
    const inner = this.inner as unknown as { getFilesContainingLowerNames?: (n: string[]) => Promise<Map<string, Set<string>>> };
    if (typeof inner.getFilesContainingLowerNames !== 'function') return Promise.resolve(new Map());
    return inner.getFilesContainingLowerNames.call(this.inner, names);
  }

  /** Batched per-file name sets (see SpannerStore.getNodeNamesGroupedByFile). */
  getNodeNamesGroupedByFile(paths: string[]): Promise<Map<string, Set<string>>> {
    const inner = this.inner as unknown as { getNodeNamesGroupedByFile?: (p: string[]) => Promise<Map<string, Set<string>>> };
    if (typeof inner.getNodeNamesGroupedByFile !== 'function') return Promise.resolve(new Map());
    return inner.getNodeNamesGroupedByFile.call(this.inner, paths);
  }
  getStats(...a: Parameters<GraphStore['getStats']>) { return this.inner.getStats(...a); }
  getNodeAndEdgeCount(...a: Parameters<GraphStore['getNodeAndEdgeCount']>) { return this.inner.getNodeAndEdgeCount(...a); }
  getUnresolvedReferencesCount(...a: Parameters<GraphStore['getUnresolvedReferencesCount']>) { return this.inner.getUnresolvedReferencesCount(...a); }
  getLastIndexedAt(...a: Parameters<GraphStore['getLastIndexedAt']>) { return this.inner.getLastIndexedAt(...a); }
  getDominantFile(...a: Parameters<GraphStore['getDominantFile']>) { return this.inner.getDominantFile(...a); }
  getTopRouteFile(...a: Parameters<GraphStore['getTopRouteFile']>) { return this.inner.getTopRouteFile(...a); }
  getRoutingManifest(...a: Parameters<GraphStore['getRoutingManifest']>) { return this.inner.getRoutingManifest(...a); }
  getMetadata(...a: Parameters<GraphStore['getMetadata']>) { return this.inner.getMetadata(...a); }
  setMetadata(...a: Parameters<GraphStore['setMetadata']>) { return this.inner.setMetadata(...a); }
  getSegmentNameCounts(...a: Parameters<GraphStore['getSegmentNameCounts']>) { return this.inner.getSegmentNameCounts(...a); }
  getSegmentCoOccurrence(...a: Parameters<GraphStore['getSegmentCoOccurrence']>) { return this.inner.getSegmentCoOccurrence(...a); }
  getNamesForSegment(...a: Parameters<GraphStore['getNamesForSegment']>) { return this.inner.getNamesForSegment(...a); }
  getDistinctNodeNames(...a: Parameters<GraphStore['getDistinctNodeNames']>) { return this.inner.getDistinctNodeNames(...a); }
}
