/**
 * grpc-links.ts: the shared symbol, and which Kotlin refs and Go graph rows
 * count as a gRPC call or implementation. No database.
 */
import { describe, expect, it } from 'vitest';
import {
  goGrpcRows, grpcSymbol, isGeneratedOrMockFile, kotlinGrpcRows, parseGrpcSymbol, type GoServerMethod, type ScipExtRef,
} from '../src/registry/grpc-links';
import { parseScipSymbol, symbolHash } from '../src/registry/symbol-parser';

const KT = 'scip-java maven . . com/acme/orders/proto/OrderServiceGrpcKt#';
const ext = (symbolFull: string, edgeKind: string, over: Partial<ScipExtRef> = {}): ScipExtRef =>
  ({ symbolFull, edgeKind, nodeId: 'method:1', firstLine: 7, occCount: 1, ...over });
const CREATE = 'grpc . . . OrderService#CreateOrder().';

describe('shared gRPC symbol', () => {
  it('is the same for Kotlin and Go casing, and is a valid SCIP symbol', () => {
    expect(grpcSymbol('OrderService', 'createOrder')).toBe(CREATE);
    expect(grpcSymbol('OrderService', 'CreateOrder')).toBe(CREATE);
    expect(parseScipSymbol(CREATE)?.symbolNorm).toBe(CREATE);
    expect(parseGrpcSymbol(CREATE)).toEqual({ service: 'OrderService', method: 'CreateOrder' });
    expect(parseGrpcSymbol('scip-go gomod x . y/Z#')).toBeNull();
  });
});

describe('Kotlin', () => {
  it('stub calls become refs and ImplBase overrides become defs', () => {
    const rows = kotlinGrpcRows('src/Orders.kt', [
      ext(`${KT}OrderServiceCoroutineStub#createOrder().`, 'calls', { occCount: 2 }),
      ext(`${KT}OrderServiceCoroutineImplBase#cancelOrder().`, 'overrides', { nodeId: 'method:2' }),
    ]);
    expect(rows.refs).toEqual([{
      symbolHash: symbolHash(CREATE), symbolNorm: CREATE, symbolFull: CREATE,
      edgeKind: 'calls', nodeId: 'method:1', occCount: 2, firstLine: 7,
    }]);
    expect(rows.defs).toEqual([{
      symbolHash: symbolHash(grpcSymbol('OrderService', 'CancelOrder')), symbolNorm: grpcSymbol('OrderService', 'CancelOrder'),
      symbolFull: grpcSymbol('OrderService', 'CancelOrder'), nodeId: 'method:2', kind: 'method',
    }]);
  });

  it('ignores other edge kinds, other classes and mismatched service names', () => {
    const rows = kotlinGrpcRows('src/Orders.kt', [
      ext(`${KT}OrderServiceCoroutineStub#`, 'references'),
      ext(`${KT}OrderServiceCoroutineStub#createOrder().`, 'overrides'),
      ext(`${KT}OrderServiceCoroutineImplBase#createOrder().`, 'calls'),
      ext(`${KT}OtherCoroutineStub#createOrder().`, 'calls'),
      ext('scip-java maven . . com/acme/Repo#createOrder().', 'calls'),
    ]);
    expect(rows).toEqual({ defs: [], refs: [] });
  });

  it('writes one row per method: calls add up and point at the earliest caller', () => {
    const rows = kotlinGrpcRows('src/Orders.kt', [
      ext(`${KT}OrderServiceCoroutineStub#createOrder().`, 'calls', { firstLine: 30, nodeId: 'method:late' }),
      ext(`${KT}OrderServiceCoroutineStub#createOrder(+1).`, 'calls', { firstLine: 9, nodeId: 'method:early' }),
    ]);
    expect(rows.refs).toHaveLength(1);
    expect(rows.refs[0]).toMatchObject({ occCount: 2, firstLine: 9, nodeId: 'method:early' });
  });
});

describe('Go', () => {
  const call = (target: string) => ({ callerId: 'method:c', line: 84, target });
  const impl = (over: Partial<GoServerMethod> = {}): GoServerMethod => ({
    nodeId: 'method:s', kind: 'method', method: 'CreateOrder', structFile: 'grpc/server.go', base: 'UnimplementedOrderServiceServer', ...over,
  });

  it('client interface calls become refs', () => {
    expect(goGrpcRows('internal/order.go', [call('OrderServiceClient::CreateOrder')], []).refs)
      .toMatchObject([{ symbolNorm: CREATE, nodeId: 'method:c', firstLine: 84, occCount: 1, edgeKind: 'calls' }]);
  });

  it('ignores constructors, server types and stream handles', () => {
    const rows = goGrpcRows('internal/order.go', [
      call('NewOrderServiceClient'), call('OrderServiceServer::CreateOrder'), call('OrderService_WatchClient::Recv'),
      call('orderServiceClient::CreateOrder'),
    ], []);
    expect(rows.refs).toEqual([]);
  });

  it('server methods become defs, only in the package of their struct', () => {
    expect(goGrpcRows('grpc/server.go', [], [impl()]).defs).toMatchObject([{ symbolNorm: CREATE, nodeId: 'method:s', kind: 'method' }]);
    expect(goGrpcRows('grpc/server_orders.go', [], [impl()]).defs).toHaveLength(1);
    expect(goGrpcRows('other/server.go', [], [impl()]).defs).toEqual([]);
    expect(goGrpcRows('grpc/server.go', [], [impl({ method: 'mustEmbedUnimplementedOrderServiceServer' })]).defs).toEqual([]);
  });
});

describe('generated and mock files', () => {
  it.each([
    'pb/orders_grpc.pb.go', 'build/gen/OrderServiceGrpcKt.kt', 'internal/mock_orders.go', 'mock_orders.go',
    'internal/orders_mock.go', 'internal/mock/orders.go', 'internal/mocks/orders.go', 'mocks/orders.go',
  ])('%s contributes nothing', (file) => {
    expect(isGeneratedOrMockFile(file)).toBe(true);
    expect(goGrpcRows(file, [{ callerId: 'm', line: 1, target: 'OrderServiceClient::CreateOrder' }], [])).toEqual({ defs: [], refs: [] });
    expect(kotlinGrpcRows(file, [ext(`${KT}OrderServiceCoroutineStub#createOrder().`, 'calls')])).toEqual({ defs: [], refs: [] });
  });

  it.each(['internal/order.go', 'src/OrderHandler.kt', 'internal/mockery/x.go', 'internal/hammock/x.go'])('%s counts', (file) => {
    expect(isGeneratedOrMockFile(file)).toBe(false);
  });
});
