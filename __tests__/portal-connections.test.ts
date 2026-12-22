/**
 * The dashboard's connections panel (docs/design/dashboard-connections.md):
 * grouping, when the links are read, the markup, and the reload of an open
 * page. Fake reads and a fake clock; the queries themselves are covered by
 * helpers/grpc-push-check.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vm from 'vm';
import { buildPortalData, type PortalSources } from '../src/portal/collect';
import { createConnectionsReader, groupConnections, openConnectionsReader, type ConnectionReads } from '../src/portal/connections';
import { startDashboard, type DashboardHandle } from '../src/portal/dashboard';
import { renderPortal } from '../src/portal/render';
import type { PortalData, RepoConnection } from '../src/portal/types';
import { grpcSymbol } from '../src/registry/grpc-links';
import { RegistryStore, type GrpcLinkRow, type RegistryJobRow, type RegistryRepoRow } from '../src/registry/registry-store';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');

function link(over: Partial<GrpcLinkRow> & { service?: string; method?: string } = {}): GrpcLinkRow {
  const { service = 'OrderService', method = 'CreateOrder', ...rest } = over;
  return {
    symbolNorm: grpcSymbol(service, method),
    callerRepoId: 'acme/edge', callerFile: 'client/order.go', callerLine: 77,
    handlerRepoId: 'acme/api', handlerFile: 'grpc/order_server.go', handlerNodeId: 'n1',
    ...rest,
  };
}

const repo = (repoId: string, updatedAt = '2026-12-22T11:00:00.000001Z'): RegistryRepoRow => ({
  repo_id: repoId, git_remote: null, default_branch: 'main', graph_database: `db-${repoId}`,
  languages: ['go'], head_sha: 'abcdef1234', extractor_version: '25', artifact_policy: 'scip',
  writer_epoch: 1, active_job_id: null, updated_at: updatedAt,
});
const REPOS = [repo('acme/api'), repo('acme/edge')];

const job = (state: string, id = 'j1'): RegistryJobRow => ({
  job_id: id, epoch: 1, kind: 'sync', target_sha: 'abcdef12', corpus_hash: null, state,
  stage_detail: null, artifact_uri: null, error_stage: null, error_message: null, worker: 'w1',
  heartbeat_at: '2026-12-22T11:59:59.000Z', created_at: '2026-12-22T11:00:00.000Z',
  finished_at: state === 'DONE' ? '2026-12-22T11:03:00.000Z' : null,
});

const sources = (over: Partial<PortalSources> = {}): PortalSources => ({
  instance: { project: 'acme-prod', instance: 'cg', registryDatabase: 'codegraph-registry' },
  nowMs: NOW,
  listRepos: async () => REPOS,
  listRecentJobs: async () => [job('DONE')],
  getJobEvents: async () => [],
  sampleGraph: async () => null,
  ...over,
});

describe('groupConnections', () => {
  const noLine = () => null;

  it('groups by pair, sorted by caller, then implementer; services and methods sorted inside', () => {
    const pairs = groupConnections([
      link({ callerRepoId: 'b', handlerRepoId: 'z' }),
      link({ callerRepoId: 'a', handlerRepoId: 'z' }),
      link({ callerRepoId: 'a', handlerRepoId: 'y' }),
      link({ callerRepoId: 'c', service: 'Stock', method: 'Reserve' }),
      link({ callerRepoId: 'c', service: 'Orders', method: 'List' }),
      link({ callerRepoId: 'c', service: 'Orders', method: 'Get' }),
    ], noLine);
    expect(pairs.map((p) => [p.caller, p.implementer, p.methodCount, p.serviceCount])).toEqual([
      ['a', 'y', 1, 1], ['a', 'z', 1, 1], ['b', 'z', 1, 1], ['c', 'acme/api', 3, 2],
    ]);
    expect(pairs[3]!.methods.map((m) => `${m.service}/${m.method}`)).toEqual(['Orders/Get', 'Orders/List', 'Stock/Reserve']);
  });

  it('lists every caller and handler of one method once', () => {
    const [pair] = groupConnections([
      link({ callerFile: 'b.go', callerLine: 2, handlerFile: 'h1.go', handlerNodeId: 'n1' }),
      link({ callerFile: 'b.go', callerLine: 2, handlerFile: 'h2.go', handlerNodeId: 'n2' }),
      link({ callerFile: 'a.go', callerLine: null, handlerFile: 'h1.go', handlerNodeId: 'n1' }),
      link({ callerFile: 'a.go', callerLine: null, handlerFile: 'h2.go', handlerNodeId: 'n2' }),
    ], (r) => (r.handlerNodeId === 'n1' ? 10 : 20));
    expect(pair!.methodCount).toBe(1);
    expect(pair!.methods[0]).toEqual({
      service: 'OrderService', method: 'CreateOrder',
      callers: [{ file: 'a.go', line: null }, { file: 'b.go', line: 2 }],
      handlers: [{ file: 'h1.go', line: 10 }, { file: 'h2.go', line: 20 }],
    });
  });

  it('leaves out test files at either end', () => {
    expect(groupConnections([
      link({ callerFile: 'client/order_test.go' }),
      link({ handlerFile: 'src/test/kotlin/FakeOrders.kt' }),
    ], noLine)).toEqual([]);
  });

  it('lists 100 methods per pair and keeps the full count', () => {
    const rows = Array.from({ length: 130 }, (_, i) => link({ method: `M${i}`, service: `S${i % 3}` }));
    const [pair] = groupConnections(rows, noLine);
    expect(pair!.methods).toHaveLength(100);
    expect([pair!.methodCount, pair!.serviceCount]).toEqual([130, 3]);
  });
});

describe('the connections reader', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
  afterEach(() => { vi.useRealTimers(); });

  const fakes = (over: Partial<ConnectionReads> = {}) => ({
    links: vi.fn(over.links ?? (async () => [link()])),
    handlerLines: vi.fn(over.handlerLines ?? (async () => new Map([['n1', 41]]))),
  });
  const snapshot = async (connections: PortalSources['connections'], repos = REPOS) =>
    (await buildPortalData(sources({ listRepos: async () => repos, connections }))).connections;

  it('reads once while no repo changes, whatever their order', async () => {
    const reads = fakes();
    const read = createConnectionsReader(reads);
    const first = await snapshot(read);
    expect(first![0]!.methods[0]!.handlers).toEqual([{ file: 'grpc/order_server.go', line: 41 }]);
    expect(reads.handlerLines).toHaveBeenCalledWith('db-acme/api', ['n1']);
    for (let i = 0; i < 9; i++) {
      vi.advanceTimersByTime(5_000);
      expect(await snapshot(read, [...REPOS].reverse())).toEqual(first);
    }
    expect(reads.links).toHaveBeenCalledTimes(1);
    expect(reads.handlerLines).toHaveBeenCalledTimes(1);
  });

  it('reads again when a repo is updated and when one is dropped', async () => {
    const reads = fakes();
    const read = createConnectionsReader(reads);
    await snapshot(read);
    // Microseconds count: Date.parse would call these two equal.
    await snapshot(read, [repo('acme/api', '2026-12-22T11:00:00.000002Z'), REPOS[1]!]);
    expect(reads.links).toHaveBeenCalledTimes(2);
    await snapshot(read, [REPOS[1]!]);
    expect(reads.links).toHaveBeenCalledTimes(3);
  });

  it('a failed read gives null and is tried again only after 30 seconds', async () => {
    let up = false;
    const reads = fakes({ links: async () => { if (!up) throw new Error('down'); return [link()]; } });
    const read = createConnectionsReader(reads);
    expect(await snapshot(read)).toBeNull();
    up = true;
    vi.advanceTimersByTime(29_999);
    expect(await snapshot(read)).toBeNull();
    expect(reads.links).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(await snapshot(read)).toHaveLength(1);
    expect(reads.links).toHaveBeenCalledTimes(2);
  });

  it.each(['links', 'handlerLines'] as const)('%s that never answers gives null after 5 seconds', async (which) => {
    const reads = fakes({ [which]: () => new Promise<never>(() => undefined) });
    const read = createConnectionsReader(reads);
    let result: unknown = 'pending';
    void snapshot(read).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(await snapshot(read)).toBeNull();
    expect(reads.links).toHaveBeenCalledTimes(1);
  });

  it('shows the file without a line when the graph is unreadable or lacks the node', async () => {
    for (const handlerLines of [async () => { throw new Error('gone'); }, async () => new Map<string, number>()]) {
      const got = await snapshot(createConnectionsReader(fakes({ handlerLines })));
      expect(got![0]!.methods[0]!.handlers).toEqual([{ file: 'grpc/order_server.go', line: null }]);
    }
  });

  it('reads the lines again 30 seconds after a graph could not be read', async () => {
    let linksUp = true, graphUp = false;
    const reads = fakes({
      links: async () => { if (!linksUp) throw new Error('down'); return [link()]; },
      handlerLines: async () => { if (!graphUp) throw new Error('refused'); return new Map([['n1', 41]]); },
    });
    const read = createConnectionsReader(reads);
    const line = async () => (await snapshot(read))![0]!.methods[0]!.handlers[0]!.line;
    expect(await line()).toBeNull();
    graphUp = true;
    vi.advanceTimersByTime(29_999);
    expect(await line()).toBeNull();
    expect(reads.links).toHaveBeenCalledTimes(1);
    linksUp = false;
    vi.advanceTimersByTime(1);
    expect(await line()).toBeNull(); // a failed retry keeps the rows
    expect(reads.links).toHaveBeenCalledTimes(2);
    linksUp = true;
    vi.advanceTimersByTime(30_000);
    expect(await line()).toBe(41);
    vi.advanceTimersByTime(3_600_000);
    expect(await line()).toBe(41);
    expect(reads.links).toHaveBeenCalledTimes(3);
  });

  it('shows a slow read once it finishes, and starts no other meanwhile', async () => {
    const reads = fakes({ links: () => new Promise((resolve) => { setTimeout(() => resolve([link()]), 60_000); }) });
    const read = createConnectionsReader(reads);
    const first = snapshot(read);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBeNull();
    await vi.advanceTimersByTimeAsync(54_999);
    expect(await snapshot(read)).toBeNull(); // at once: the clock does not move here
    await vi.advanceTimersByTimeAsync(1);
    expect(await snapshot(read)).toHaveLength(1);
    expect(reads.links).toHaveBeenCalledTimes(1);
  });

  it('closing never rejects, so it cannot fail a command that has done its work', async () => {
    const close = vi.fn(async () => { throw new Error('1 session leak(s) detected.'); });
    const open = vi.spyOn(RegistryStore, 'open').mockReturnValue({ close } as unknown as RegistryStore);
    try {
      await expect(openConnectionsReader({ instance: 'cg' }).close()).resolves.toBeUndefined();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });

  it('without a reader the snapshot has no field', async () => {
    expect('connections' in await buildPortalData(sources())).toBe(false);
  });
});

describe('the connections panel', () => {
  const page = async (connections: RepoConnection[] | null | undefined, repos = REPOS): Promise<string> => {
    const data = await buildPortalData(sources({ listRepos: async () => repos }));
    return renderPortal(connections === undefined ? data : { ...data, connections });
  };
  const HEADING = '<h2>Connections between repos</h2>';

  it('lists pairs, closed, between the status chips and the cards', async () => {
    const html = await page(groupConnections([
      link(), link({ method: 'GetOrder', handlerNodeId: 'gone' }),
    ], (r) => (r.handlerNodeId === 'n1' ? 41 : null)));
    expect(html.indexOf('<div class="health">')).toBeLessThan(html.indexOf(HEADING));
    expect(html.indexOf(HEADING)).toBeLessThan(html.indexOf('<div class="cards">'));
    expect(html).toContain(`<details class="conns">\n    <summary>${HEADING}</summary>`); // the panel folds
    expect(html).toContain('<details class="conn">');
    expect(html).toContain('acme/edge → acme/api');
    expect(html).toContain('2 methods in 1 service<');
    expect(html.match(/class="conn-svc"/g)).toHaveLength(1); // the service is named once
    expect(html).toContain('client/order.go:77');
    expect(html).toContain('grpc/order_server.go:41');
    expect(html).toContain('<div>grpc/order_server.go</div>'); // no line known
  });

  it('drops the katanox owner from repo names, and sorts by what it shows', async () => {
    const html = await page(groupConnections([
      link({ callerRepoId: 'katanox/pci', handlerRepoId: 'katanox/api' }),
      link({ callerRepoId: 'other/katanox', handlerRepoId: 'katanox/api' }),
      link({ callerRepoId: 'katanox-labs/x', handlerRepoId: 'katanox/api' }),
    ], () => null));
    expect([...html.matchAll(/class="conn-pair">([^<]*)</g)].map((m) => m[1])).toEqual([
      'katanox-labs/x → api', 'other/katanox → api', 'pci → api',
    ]);
  });

  it('says how many methods are not listed', async () => {
    const html = await page(groupConnections(Array.from({ length: 103 }, (_, i) => link({ method: `M${i}` })), () => null));
    expect(html).toContain('103 methods in 1 service<');
    expect(html).toContain('and 3 more');
  });

  it('explains an empty panel and a failed read', async () => {
    const empty = await page([]);
    expect(empty).toContain('No gRPC links between these repos yet. Both repos must be Go or Kotlin');
    const failed = await page(null);
    expect(failed).toContain('Connections could not be read.');
    expect(failed).toContain('<div class="cards">');
  });

  it('is absent when not requested, and with fewer than two repos', async () => {
    expect(await page(undefined)).not.toContain(HEADING);
    expect(await page([], [REPOS[0]!])).not.toContain(HEADING);
  });

  it('escapes names and paths', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const html = await page(groupConnections([
      link({ callerRepoId: evil, callerFile: `${evil}.go`, handlerRepoId: `${evil}2`, handlerFile: `${evil}2.go` }),
    ], () => null));
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

/** Runs the page's own script against a real dashboard server, as a browser
 *  would: `reload` fetches the page again and starts its script afresh. */
describe('an open page', () => {
  let handle: DashboardHandle | null = null;
  afterEach(async () => { await handle?.close(); handle = null; });

  async function openPage(collect: () => Promise<PortalData>) {
    handle = await startDashboard({ port: 0, cacheMs: 0, collect });
    const url = handle.url;
    const tab = { html: '', reloads: 0, searchOpen: false, poll: async (): Promise<void> => undefined };
    let reloaded: Promise<void> | null = null;
    const load = async (): Promise<void> => {
      tab.html = await (await fetch(url)).text();
      const script = /<script>([\s\S]*?)<\/script>/.exec(tab.html)![1]!;
      vm.runInNewContext(script, {
        fetch: (p: string) => fetch(new URL(p, url)),
        setInterval: (fn: () => Promise<void>) => { tab.poll = async () => { await fn(); await reloaded; reloaded = null; }; },
        document: { getElementById: (id: string) => (id === 'xp' && tab.searchOpen ? { hidden: false } : null) },
        location: { reload: () => { tab.reloads++; reloaded = load(); } },
      });
    };
    await load();
    return tab;
  }

  const oldLinks = groupConnections([link({ method: 'OldCall' })], () => 1);
  const newLinks = groupConnections([link({ method: 'NewCall' })], () => 1);
  const snap = async (state: string, id: string, connections: RepoConnection[] | null): Promise<PortalData> =>
    ({ ...await buildPortalData(sources({ listRecentJobs: async () => [job(state, id)] })), connections });

  it('does not reload while nothing changes', async () => {
    let clock = NOW;
    const tab = await openPage(async () => ({ ...await snap('DONE', 'j1', oldLinks), generatedAtMs: clock++ }));
    for (let i = 0; i < 10; i++) await tab.poll();
    expect(tab.reloads).toBe(0);
  });

  it('shows the new links when a push runs during one poll and ends before the next', async () => {
    let now = await snap('DONE', 'j1', oldLinks);
    const tab = await openPage(async () => now);
    now = await snap('PUSH_GRAPH', 'j2', oldLinks);
    await tab.poll(); // reloads during the push
    now = await snap('DONE', 'j2', newLinks);
    await tab.poll();
    expect(tab.html).toContain('NewCall');
    expect(tab.html).not.toContain('OldCall');
  });

  it('shows the new links when a snapshot had the finished job but the old links', async () => {
    let now = await snap('DONE', 'j1', oldLinks);
    const tab = await openPage(async () => now);
    now = await snap('DONE', 'j2', oldLinks);
    await tab.poll();
    now = await snap('DONE', 'j2', newLinks);
    await tab.poll();
    expect(tab.html).toContain('NewCall');
  });

  it('fills the panel in when a failed read succeeds later', async () => {
    let now = await snap('DONE', 'j1', null);
    const tab = await openPage(async () => now);
    expect(tab.html).toContain('Connections could not be read.');
    now = await snap('DONE', 'j1', newLinks);
    await tab.poll();
    expect(tab.html).toContain('NewCall');
  });

  it('waits while search results are open', async () => {
    let now = await snap('DONE', 'j1', oldLinks);
    const tab = await openPage(async () => now);
    now = await snap('DONE', 'j1', newLinks);
    tab.searchOpen = true;
    await tab.poll();
    expect(tab.reloads).toBe(0);
    tab.searchOpen = false;
    await tab.poll();
    expect(tab.html).toContain('NewCall');
  });
});
