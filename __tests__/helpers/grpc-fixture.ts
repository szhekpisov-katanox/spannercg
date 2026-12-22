/**
 * Two small repos on either side of gRPC, with hand-encoded SCIP artifacts:
 *
 *   Go `api`          PlaceOrder calls OrderService/CreateOrder;
 *                     StockServer implements StockService/Reserve;
 *                     OrderWrapper has a CreateOrder method but is no server.
 *   Kotlin `orders`   OrderHandler.createOrder implements OrderService/CreateOrder
 *                     (nothing local calls it); restock calls StockService/Reserve.
 */
import * as fs from 'fs';
import * as path from 'path';

// ---- minimal proto3 writer for the SCIP index ----
function varint(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
const field = (num: number, wt: number): number[] => varint((num << 3) | wt);
const lenDelim = (num: number, payload: number[]): number[] => [...field(num, 2), ...varint(payload.length), ...payload];
const str = (num: number, s: string): number[] => lenDelim(num, [...Buffer.from(s, 'utf8')]);
const vint = (num: number, n: number): number[] => [...field(num, 0), ...varint(n)];
const occ = (line: number, symbol: string, roles = 0): number[] =>
  lenDelim(2, [...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
const implementsRel = (symbol: string, target: string): number[] =>
  lenDelim(3, [...str(1, symbol), ...lenDelim(4, [...str(1, target), ...vint(3, 1)])]);
const doc = (relPath: string, parts: number[][]): number[] => lenDelim(2, [...str(1, relPath), ...parts.flat()]);

/** 0-based line of the first line that contains `needle`. */
function lineOf(source: string, needle: string): number {
  const i = source.split('\n').findIndex((l) => l.includes(needle));
  if (i < 0) throw new Error(`fixture has no line with ${needle}`);
  return i;
}

function write(dir: string, files: Record<string, string>): void {
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), text);
  }
}

const GO = 'scip-go gomod example.com/api v1 `example.com/api/';
export const GO_CALLER = 'internal/order.go';
export const GO_SERVER = 'grpc/stock_server.go';
export const KT_HANDLER = 'src/main/kotlin/OrderHandler.kt';

const stub = (service: string, method: string): string => `package pb

import "context"

type ${service}Client interface {
	${method}(ctx context.Context, in *Req) (*Res, error)
}

type ${service}Server interface {
	${method}(ctx context.Context, in *Req) (*Res, error)
}

type Unimplemented${service}Server struct {
}

func (Unimplemented${service}Server) ${method}(ctx context.Context, in *Req) (*Res, error) {
	return nil, nil
}
`;

/** Write the Go repo and its artifact (into `scipDir`); returns the artifact path. */
export function writeGoRepo(dir: string, scipDir: string, opts: { withCall?: boolean } = {}): string {
  const withCall = opts.withCall ?? true;
  const orderPb = stub('OrderService', 'CreateOrder');
  const stockPb = stub('StockService', 'Reserve');
  const caller = `package internal

import (
	"context"
	"example.com/api/pb"
)

type OrderWrapper struct {
	client pb.OrderServiceClient
}

func (w *OrderWrapper) CreateOrder(ctx context.Context) error {
	return nil
}

func (w *OrderWrapper) PlaceOrder(ctx context.Context) error {
${withCall ? '	_, err := w.client.CreateOrder(ctx, nil)\n	return err' : '	return nil'}
}
`;
  const server = `package grpc

import (
	"context"
	"example.com/api/pb"
)

type StockServer struct {
	pb.UnimplementedStockServiceServer
}

func (s *StockServer) Reserve(ctx context.Context, in *pb.Req) (*pb.Res, error) {
	return nil, nil
}
`;
  write(dir, { 'pb/order_grpc.pb.go': orderPb, 'pb/stock_grpc.pb.go': stockPb, [GO_CALLER]: caller, [GO_SERVER]: server });

  const pbDoc = (file: string, src: string, service: string, method: string): number[] => doc(file, [
    occ(lineOf(src, `type ${service}Client`), `${GO}pb\`/${service}Client#`, 1),
    occ(lineOf(src, `type ${service}Client`) + 1, `${GO}pb\`/${service}Client#${method}().`, 1),
    occ(lineOf(src, `type Unimplemented${service}Server`), `${GO}pb\`/Unimplemented${service}Server#`, 1),
    occ(lineOf(src, `func (Unimplemented${service}Server)`), `${GO}pb\`/Unimplemented${service}Server#${method}().`, 1),
  ]);
  const artifact = path.join(scipDir, 'go.scip');
  fs.writeFileSync(artifact, Buffer.from([
    ...pbDoc('pb/order_grpc.pb.go', orderPb, 'OrderService', 'CreateOrder'),
    ...pbDoc('pb/stock_grpc.pb.go', stockPb, 'StockService', 'Reserve'),
    ...doc(GO_CALLER, [
      occ(lineOf(caller, 'client pb.'), `${GO}pb\`/OrderServiceClient#`),
      occ(lineOf(caller, ') PlaceOrder'), `${GO}internal\`/OrderWrapper#PlaceOrder().`, 1),
      ...(withCall ? [occ(lineOf(caller, 'w.client.CreateOrder'), `${GO}pb\`/OrderServiceClient#CreateOrder().`)] : []),
    ]),
    ...doc(GO_SERVER, [
      occ(lineOf(server, 'pb.UnimplementedStockServiceServer'), `${GO}pb\`/UnimplementedStockServiceServer#`),
      occ(lineOf(server, ') Reserve'), `${GO}grpc\`/StockServer#Reserve().`, 1),
    ]),
  ]));
  return artifact;
}

/** Write the Kotlin repo and its artifact (into `scipDir`); returns the artifact path. */
export function writeKotlinRepo(dir: string, scipDir: string): string {
  const handler = `package com.acme.orders

class OrderHandler(private val stock: StockServiceGrpcKt.StockServiceCoroutineStub) :
    OrderServiceGrpcKt.OrderServiceCoroutineImplBase() {

    override suspend fun createOrder(request: Req): Res {
        return Res()
    }

    suspend fun restock(request: Req) {
        stock.reserve(request)
    }
}
`;
  write(dir, { [KT_HANDLER]: handler });
  const own = 'scip-java maven . . com/acme/orders/OrderHandler#';
  const gen = 'scip-java maven . . com/acme/proto/';
  const artifact = path.join(scipDir, 'kotlin.scip');
  fs.writeFileSync(artifact, Buffer.from(doc(KT_HANDLER, [
    occ(lineOf(handler, 'fun createOrder'), `${own}createOrder().`, 1),
    occ(lineOf(handler, 'fun restock'), `${own}restock().`, 1),
    occ(lineOf(handler, 'stock.reserve'), `${gen}StockServiceGrpcKt#StockServiceCoroutineStub#reserve().`),
    implementsRel(`${own}createOrder().`, `${gen}OrderServiceGrpcKt#OrderServiceCoroutineImplBase#createOrder().`),
  ])));
  return artifact;
}
