/**
 * Cross-repo gRPC links (docs/design/cross-repo-grpc.md).
 *
 * Every repo generates its own gRPC code under its own names, so the two ends
 * of a call never share a SCIP symbol. The registry push therefore writes one
 * extra row per end under a shared synthetic symbol built from the service and
 * method name: a `symbol_defs` row for an implementation, a `symbol_refs` row
 * (edge kind `calls`) for a call. `lookupSymbol` then returns both ends.
 *
 * Pure functions only: the push supplies the SCIP refs and the Go graph rows.
 */
import { isGeneratedFile } from '../extraction/generated-detection';
import { symbolHash } from './symbol-parser';
import type { RegistryFileBundle } from './registry-store';

/** Every shared symbol starts with this; the registry stores filter on it. */
export const GRPC_SYMBOL_PREFIX = 'grpc . . . ';

type DefRow = RegistryFileBundle['defs'][number];
type RefRow = RegistryFileBundle['refs'][number];

export interface GrpcRows {
  defs: DefRow[];
  refs: RefRow[];
}

/** A `scip_ext_refs` row, as QueryBuilder.getScipExtRefsByFile returns it. */
export interface ScipExtRef {
  symbolFull: string;
  nodeId: string;
  edgeKind: string;
  firstLine: number | null;
  occCount: number;
}

/** A compiler-verified Go call into a `*_grpc.pb.go` file. */
export interface GoStubCall {
  callerId: string;
  line: number | null;
  /** Qualified name of the called node, e.g. `OrderServiceClient::CreateOrder`. */
  target: string;
}

/** A method of a Go struct that references `base`. */
export interface GoServerMethod {
  nodeId: string;
  kind: string;
  method: string;
  structFile: string;
  /** e.g. `UnimplementedOrderServiceServer`. */
  base: string;
}

/** Kotlin generates `createOrder` for the proto method `CreateOrder`. */
const upperFirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function grpcSymbol(service: string, method: string): string {
  return `${GRPC_SYMBOL_PREFIX}${service}#${upperFirst(method)}().`;
}

export function parseGrpcSymbol(symbolNorm: string): { service: string; method: string } | null {
  if (!symbolNorm.startsWith(GRPC_SYMBOL_PREFIX)) return null;
  const m = /^(\w+)#(\w+)\(\)\.$/.exec(symbolNorm.slice(GRPC_SYMBOL_PREFIX.length));
  return m ? { service: m[1]!, method: m[2]! } : null;
}

/** Generated and mock files are neither callers nor handlers. Wider than
 *  isGeneratedFile, which also drives ranking and so must not change here. */
export function isGeneratedOrMockFile(filePath: string): boolean {
  return isGeneratedFile(filePath)
    || /GrpcKt\.kt$/.test(filePath)
    || /(^|\/)mock_[^/]+\.go$/.test(filePath)
    || /(^|\/)mocks?\//.test(filePath);
}

const KOTLIN_STUB_CALL = /(?:^|\/)(\w+)GrpcKt#\1CoroutineStub#(\w+)\((?:\+\d+)?\)\.$/;
const KOTLIN_OVERRIDE = /(?:^|\/)(\w+)GrpcKt#\1CoroutineImplBase#(\w+)\((?:\+\d+)?\)\.$/;

/** Rows for a Kotlin file, from the external references SCIP recorded. */
export function kotlinGrpcRows(filePath: string, extRefs: readonly ScipExtRef[]): GrpcRows {
  const rows = new RowSet();
  if (isGeneratedOrMockFile(filePath)) return rows.result();
  for (const r of extRefs) {
    const descriptor = r.symbolFull.slice(r.symbolFull.lastIndexOf(' ') + 1);
    if (r.edgeKind === 'calls') {
      const m = KOTLIN_STUB_CALL.exec(descriptor);
      if (m) rows.addCall(m[1]!, m[2]!, r.nodeId, r.firstLine, r.occCount);
    } else if (r.edgeKind === 'overrides') {
      const m = KOTLIN_OVERRIDE.exec(descriptor);
      if (m) rows.addImplementation(m[1]!, m[2]!, r.nodeId, 'method');
    }
  }
  return rows.result();
}

// No underscore in the service: `Orders_WatchClient` is a stream handle, and
// its `Recv` is not an RPC.
const GO_CLIENT_METHOD = /^([A-Z][A-Za-z0-9]*)Client::([A-Z]\w*)$/;
const GO_SERVER_BASE = /^Unimplemented([A-Z]\w*)Server$/;
const dirOf = (p: string): string => p.slice(0, p.lastIndexOf('/') + 1);

/** Rows for a Go file, from its compiler-verified graph edges. */
export function goGrpcRows(
  filePath: string,
  calls: readonly GoStubCall[],
  serverMethods: readonly GoServerMethod[]
): GrpcRows {
  const rows = new RowSet();
  if (isGeneratedOrMockFile(filePath)) return rows.result();
  for (const c of calls) {
    const m = GO_CLIENT_METHOD.exec(c.target);
    if (m) rows.addCall(m[1]!, m[2]!, c.callerId, c.line, 1);
  }
  for (const s of serverMethods) {
    // The struct was found by name; a Go type and its methods share a package.
    if (dirOf(s.structFile) !== dirOf(filePath)) continue;
    const m = GO_SERVER_BASE.exec(s.base);
    if (m && /^[A-Z]/.test(s.method)) rows.addImplementation(m[1]!, s.method, s.nodeId, s.kind);
  }
  return rows.result();
}

/** One row per file and gRPC method (the registry's primary key). The first
 *  implementation wins; calls add up and point at the earliest caller. */
class RowSet {
  private readonly defs = new Map<string, DefRow>();
  private readonly refs = new Map<string, RefRow>();

  addImplementation(service: string, method: string, nodeId: string, kind: string): void {
    const symbol = grpcSymbol(service, method);
    if (this.defs.has(symbol)) return;
    this.defs.set(symbol, { symbolHash: symbolHash(symbol), symbolNorm: symbol, symbolFull: symbol, nodeId, kind });
  }

  addCall(service: string, method: string, nodeId: string, line: number | null, occCount: number): void {
    const symbol = grpcSymbol(service, method);
    const cur = this.refs.get(symbol);
    if (!cur) {
      this.refs.set(symbol, {
        symbolHash: symbolHash(symbol), symbolNorm: symbol, symbolFull: symbol,
        edgeKind: 'calls', nodeId, occCount, firstLine: line,
      });
      return;
    }
    cur.occCount += occCount;
    if (line !== null && (cur.firstLine === null || line < cur.firstLine)) {
      cur.firstLine = line;
      cur.nodeId = nodeId;
    }
  }

  result(): GrpcRows {
    return { defs: [...this.defs.values()], refs: [...this.refs.values()] };
  }
}
