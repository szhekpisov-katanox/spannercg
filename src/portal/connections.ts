/**
 * The dashboard's "Connections between repos" panel: which repo calls which
 * over gRPC (docs/design/dashboard-connections.md).
 *
 * `groupConnections` is pure. `createConnectionsReader` decides when to read:
 * the links query scans a whole registry table, so its result is kept until a
 * repo changes, or retried if a graph could not be read.
 * `openConnectionsReader` backs it with the real stores.
 */

import { fromConnectionProfile, toConnectionProfile } from '../db/connection-profile';
import { pgLimitSampling } from '../db/pg-client'; // pg-fork: postgres backend
import { SpannerStore } from '../db/spanner-store';
import { parseGrpcSymbol } from '../registry/grpc-links';
import {
  RegistryStore,
  type GrpcLinkRow,
  type RegistryConfig,
  type RegistryRepoRow,
} from '../registry/registry-store';
import { isTestFile } from '../search/query-utils';
import { repoLabel } from './metrics';
import type { RepoConnection, RpcPlace } from './types';

const MAX_METHODS = 100;
/** For the links and the handler lines together. Every snapshot waits for
 *  them, and so do search, the file viewer and the graph tab. */
const READ_TIMEOUT_MS = 5_000;
/** After a failed or incomplete read, how long to wait before the next try. */
const RETRY_AFTER_MS = 30_000;

/** Never rejects: null means that the read failed or took too long. */
export type ConnectionsReader = (repos: RegistryRepoRow[]) => Promise<RepoConnection[] | null>;

export interface ConnectionReads {
  links(): Promise<GrpcLinkRow[]>;
  /** Start lines of some nodes in a repo's graph, by node id. */
  handlerLines(graphDatabase: string, nodeIds: string[]): Promise<Map<string, number>>;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const places = (byFile: Map<string, number | null>): RpcPlace[] =>
  [...byFile].map(([file, line]) => ({ file, line })).sort((a, b) => compare(a.file, b.file));

/** Group link rows by repo pair, sorted by name. Test files are left out. */
export function groupConnections(
  rows: GrpcLinkRow[],
  handlerLine: (row: GrpcLinkRow) => number | null
): RepoConnection[] {
  interface Method { service: string; method: string; callers: Map<string, number | null>; handlers: Map<string, number | null> }
  const pairs = new Map<string, { caller: string; implementer: string; methods: Map<string, Method> }>();
  for (const row of rows) {
    const rpc = parseGrpcSymbol(row.symbolNorm);
    if (!rpc || isTestFile(row.callerFile) || isTestFile(row.handlerFile)) continue;
    const key = JSON.stringify([row.callerRepoId, row.handlerRepoId]);
    let pair = pairs.get(key);
    if (!pair) pairs.set(key, (pair = { caller: row.callerRepoId, implementer: row.handlerRepoId, methods: new Map() }));
    let method = pair.methods.get(row.symbolNorm);
    if (!method) pair.methods.set(row.symbolNorm, (method = { ...rpc, callers: new Map(), handlers: new Map() }));
    method.callers.set(row.callerFile, row.callerLine);
    method.handlers.set(row.handlerFile, handlerLine(row));
  }
  return [...pairs.values()]
    .map(({ caller, implementer, methods }) => ({
      caller,
      implementer,
      methodCount: methods.size,
      serviceCount: new Set([...methods.values()].map((m) => m.service)).size,
      methods: [...methods.values()]
        .sort((a, b) => compare(a.service, b.service) || compare(a.method, b.method))
        .slice(0, MAX_METHODS)
        .map((m) => ({ ...m, callers: places(m.callers), handlers: places(m.handlers) })),
    }))
    .sort((a, b) => compare(repoLabel(a.caller), repoLabel(b.caller)) || compare(repoLabel(a.implementer), repoLabel(b.implementer)));
}

/** `complete` is false when a graph could not be read, so its lines are missing. */
async function readConnections(
  reads: ConnectionReads,
  repos: RegistryRepoRow[]
): Promise<{ value: RepoConnection[]; complete: boolean }> {
  const rows = await reads.links();
  const nodeIds = new Map<string, Set<string>>();
  for (const r of rows) {
    const ids = nodeIds.get(r.handlerRepoId) ?? new Set();
    nodeIds.set(r.handlerRepoId, ids.add(r.handlerNodeId));
  }
  let complete = true;
  const lines = new Map<string, Map<string, number>>();
  await Promise.all([...nodeIds].map(async ([repoId, ids]) => {
    const repo = repos.find((r) => r.repo_id === repoId);
    if (!repo) return;
    try {
      lines.set(repoId, await reads.handlerLines(repo.graph_database, [...ids]));
    } catch {
      complete = false; // show the files without lines
    }
  }));
  return { value: groupConnections(rows, (r) => lines.get(r.handlerRepoId)?.get(r.handlerNodeId) ?? null), complete };
}

export function createConnectionsReader(reads: ConnectionReads): ConnectionsReader {
  let last: { key: string; value: RepoConnection[]; retryAt: number } | null = null;
  let failedAt: number | null = null;
  let running: Promise<void> | null = null;

  const run = async (key: string, repos: RegistryRepoRow[]): Promise<void> => {
    try {
      const { value, complete } = await readConnections(reads, repos);
      last = { key, value, retryAt: complete ? Infinity : Date.now() + RETRY_AFTER_MS };
      failedAt = null;
    } catch {
      failedAt = Date.now();
    } finally {
      running = null;
    }
  };

  return async (repos) => {
    // A push, a failed push and a drop all change this. The caller lists the
    // repos before we read the links, so a push in between is seen next time.
    const key = JSON.stringify(repos.map((r) => [r.repo_id, r.updated_at]).sort((a, b) => compare(a[0]!, b[0]!)));
    const known = (): RepoConnection[] | null => (last?.key === key ? last.value : null);
    if (last?.key === key && Date.now() < last.retryAt) return last.value;
    // A read that passed the time limit goes on, and a later call shows its
    // result. The stores' own query limits end one that is stuck.
    if (running || (failedAt !== null && Date.now() - failedAt < RETRY_AFTER_MS)) return known();

    let timer: NodeJS.Timeout | undefined;
    running = run(key, repos);
    await Promise.race([running, new Promise<void>((resolve) => { timer = setTimeout(resolve, READ_TIMEOUT_MS); })]);
    clearTimeout(timer);
    return known();
  };
}

/** The real reader. It keeps its own registry connection: closing one waits
 *  for a running query, so on a shared one the time limit would not help. */
export function openConnectionsReader(registry: RegistryConfig): { read: ConnectionsReader; close(): Promise<void> } {
  const store = RegistryStore.open(registry);
  const linesIn = pgLimitSampling(registry.backend, async ([database, nodeIds]: [string, string[]]) => { // pg-fork: bounded connections on postgres
    const graph = SpannerStore.open({ ...fromConnectionProfile(toConnectionProfile(registry)), database });
    try {
      const nodes = await graph.getNodesByIds(nodeIds);
      return new Map([...nodes].map(([id, node]) => [id, node.startLine]));
    } finally {
      await graph.close().catch(() => undefined);
    }
  });
  return {
    read: createConnectionsReader({
      links: () => store.listGrpcLinks(),
      handlerLines: (database, nodeIds) => linesIn([database, nodeIds]),
    }),
    // The Spanner client rejects if a slow read is still running.
    close: () => store.close().catch(() => undefined),
  };
}
