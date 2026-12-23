/**
 * The registry half of the cross-repo gRPC links, run against a real store by
 * grpc-links-pg.test.ts and grpc-links-omni.test.ts: both ends meet under the
 * shared symbol, a second push writes nothing, and a removed call removes its
 * row.
 */
import { expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../../src/index';
import type { QueryBuilder } from '../../src/db/queries';
import { grpcSymbol } from '../../src/registry/grpc-links';
import { pushRegistry } from '../../src/registry/registry-push';
import type { RegistryStore } from '../../src/registry/registry-store';
import { symbolHash } from '../../src/registry/symbol-parser';
import { GO_CALLER, GO_SERVER, KT_HANDLER, writeGoRepo, writeKotlinRepo } from './grpc-fixture';

export async function checkGrpcPush(store: RegistryStore): Promise<void> {
  const [goDir, ktDir, scipDir] = ['go', 'kt', 'scip'].map((n) => fs.mkdtempSync(path.join(os.tmpdir(), `cg-grpc-${n}-`))) as [string, string, string];
  const go = await CodeGraph.init(goDir, { index: false });
  const kt = await CodeGraph.init(ktDir, { index: false });
  const push = (cg: CodeGraph, repoId: string) => {
    const queries = (cg as unknown as { queries: QueryBuilder }).queries;
    const raw = (queries as unknown as { db: { prepare(sql: string): { all(...a: unknown[]): unknown[] } } }).db;
    return pushRegistry({ raw, queries, store, repoId, graphDatabase: `cg-${repoId}` });
  };
  const createOrder = symbolHash(grpcSymbol('OrderService', 'CreateOrder'));
  try {
    await go.indexAll({ scipIndexPath: writeGoRepo(goDir, scipDir) });
    await kt.indexAll({ scipIndexPath: writeKotlinRepo(ktDir, scipDir) });
    await push(go, 'api');
    await push(kt, 'orders');

    const order = await store.lookupSymbol(createOrder);
    // The Go wrapper also has a CreateOrder method, but it is not a server.
    expect(order.defs.map((d) => [d.repoId, d.filePath, d.kind])).toEqual([['orders', KT_HANDLER, 'method']]);
    expect(order.refs.map((r) => [r.repoId, r.filePath, r.edgeKind, r.occCount])).toEqual([['api', GO_CALLER, 'calls', 1]]);
    const callLine = fs.readFileSync(path.join(goDir, GO_CALLER), 'utf8').split('\n').findIndex((l) => l.includes('w.client.CreateOrder')) + 1;
    expect(order.refs[0]!.firstLine).toBe(callLine);

    const reserve = await store.lookupSymbol(symbolHash(grpcSymbol('StockService', 'Reserve')));
    expect(reserve.defs.map((d) => [d.repoId, d.filePath])).toEqual([['api', GO_SERVER]]);
    expect(reserve.refs.map((r) => [r.repoId, r.filePath])).toEqual([['orders', KT_HANDLER]]);

    // The narrow read returns only gRPC rows, and only of the files asked for.
    const rows = await store.getGrpcRows('api', [GO_CALLER, 'pb/order_grpc.pb.go']);
    expect(rows.defs).toEqual([]);
    expect(rows.refs).toEqual(order.refs);
    expect(await store.getGrpcRows('orders', [GO_CALLER])).toEqual({ defs: [], refs: [] });

    // The instance-wide read joins both directions.
    const createOrderLink = {
      symbolNorm: grpcSymbol('OrderService', 'CreateOrder'),
      callerRepoId: 'api', callerFile: GO_CALLER, callerLine: callLine,
      handlerRepoId: 'orders', handlerFile: KT_HANDLER, handlerNodeId: order.defs[0]!.nodeId,
    };
    const links = await store.listGrpcLinks();
    expect(links).toHaveLength(2);
    expect(links).toContainEqual(createOrderLink);
    expect(links).toContainEqual({
      symbolNorm: grpcSymbol('StockService', 'Reserve'),
      callerRepoId: 'orders', callerFile: KT_HANDLER, callerLine: reserve.refs[0]!.firstLine,
      handlerRepoId: 'api', handlerFile: GO_SERVER, handlerNodeId: reserve.defs[0]!.nodeId,
    });

    // It leaves out a link inside one repo, a call that nothing implements,
    // and a reference that is not a call.
    const row = (service: string, edgeKind = 'calls') => {
      const symbol = grpcSymbol(service, 'Get');
      return { symbolHash: symbolHash(symbol), symbolNorm: symbol, symbolFull: symbol, edgeKind, nodeId: 'n1', occCount: 1, firstLine: 1, kind: 'method' };
    };
    await store.ensureRepo('solo', { graphDatabase: 'cg-solo' });
    await store.pushFileBundles('solo', [
      { path: 'a.go', fingerprint: 'f1', defs: [row('Local'), row('ReadOnly')], refs: [row('Local'), row('Nowhere')] },
    ], [], await store.getExistingSymbolKeys('solo', ['a.go']));
    await store.ensureRepo('other', { graphDatabase: 'cg-other' });
    await store.pushFileBundles('other', [
      { path: 'b.go', fingerprint: 'f2', defs: [], refs: [row('ReadOnly', 'references')] },
    ], [], await store.getExistingSymbolKeys('other', ['b.go']));
    expect(await store.listGrpcLinks()).toHaveLength(2);

    expect((await push(go, 'api')).filesPushed).toBe(0);
    expect((await push(kt, 'orders')).filesPushed).toBe(0);

    // Removing the call removes its row; the implementation stays.
    await go.sync({ scipIndexPath: writeGoRepo(goDir, scipDir, { withCall: false }) });
    expect((await push(go, 'api')).filesPushed).toBeGreaterThan(0);
    const after = await store.lookupSymbol(createOrder);
    expect(after.refs).toEqual([]);
    expect((await store.listGrpcLinks()).map((l) => l.callerRepoId)).toEqual(['orders']);
    expect(after.defs).toHaveLength(1);
  } finally {
    go.destroy();
    kt.destroy();
    for (const d of [goDir, ktDir, scipDir]) fs.rmSync(d, { recursive: true, force: true });
  }
}
