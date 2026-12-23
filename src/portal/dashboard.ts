/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Live status dashboard — a tiny localhost HTTP server that serves the portal
 * and refreshes itself. Four routes:
 *   GET /                → the live HTML page (renderPortal, live mode)
 *   GET /api/state.json  → the raw PortalData snapshot the page polls, plus
 *                          the `signature` that tells it when to reload
 *   GET /api/search      → code search (?repo=<repoId>&q=<symbol>) via the
 *                          injected `search` runner; JSON CodeSearchResult
 *   GET /api/suggest     → symbol autocomplete (?repo=<repoId>&q=<prefix>)
 *                          via the injected `suggest` runner; JSON items
 *   GET /api/file        → full stored file body (?repo&path&q=<symbol>)
 *                          via the injected `fileView` runner (the modal)
 *
 * Binds to 127.0.0.1 only (never a public interface) — the graph is remote
 * codebase knowledge, but this viewer is a local operator tool. A short
 * snapshot cache keeps the page's 5s poll from hammering Spanner: many browser
 * tabs share one collection per `cacheMs` window.
 */

import * as http from 'http';
import type { PortalData } from './types';
import type { CallerExpansion, CodeSearchResult, FileView, SuggestItem, SymbolGraph } from './code-search';
import { portalSignature, renderPortal } from './render';

export interface DashboardOptions {
  port: number;
  /** 127.0.0.1 by default — do not expose the operator viewer publicly. */
  host?: string;
  /** Fresh snapshot producer (the real one calls collectPortalData). */
  collect: () => Promise<PortalData>;
  /** Reuse a snapshot for this long across requests. Default 3000ms. */
  cacheMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /**
   * Code-search runner behind GET /api/search (the search bar): symbol in,
   * snippet blocks out. The real one (wired by the CLI) queries the repo's
   * graph database directly. Absent → 501 and the page hides the search bar.
   * `graphDatabase` is the repo's database id from the registry row.
   */
  search?: (graphDatabase: string, symbol: string, offset: number) => Promise<CodeSearchResult>;
  /** Symbol autocomplete behind GET /api/suggest — same wiring as `search`. */
  suggest?: (graphDatabase: string, prefix: string) => Promise<SuggestItem[]>;
  /** Full-file body behind GET /api/file (the click-to-open viewer). */
  fileView?: (graphDatabase: string, path: string, symbol: string) => Promise<FileView>;
  /**
   * Graph tab behind GET /api/graph: `q=<symbol>` builds the initial
   * reference/call-chain graph; `id=<nodeId>` expands one more caller level
   * using the exact primary key a prior response handed the client.
   */
  graph?: (graphDatabase: string, req: { symbol?: string; nodeId?: string }) => Promise<SymbolGraph | CallerExpansion | { error: string }>;
  /** Repo-aware placeholder example behind GET /api/hint (a popular symbol). */
  hint?: (graphDatabase: string) => Promise<{ symbol: string | null }>;
}

export interface DashboardHandle {
  server: http.Server;
  /** The bound port (useful when 0 was requested). */
  port: number;
  url: string;
  close: () => Promise<void>;
}

/** Start the dashboard. Resolves once it is listening. */
export function startDashboard(opts: DashboardOptions): Promise<DashboardHandle> {
  const host = opts.host ?? '127.0.0.1';
  const cacheMs = opts.cacheMs ?? 3000;
  const now = opts.now ?? Date.now;

  let cached: { at: number; data: PortalData } | null = null;
  let inflight: Promise<PortalData> | null = null;

  async function snapshot(): Promise<PortalData> {
    if (cached && now() - cached.at < cacheMs) return cached.data;
    if (inflight) return inflight;
    inflight = opts.collect()
      .then((data) => { cached = { at: now(), data }; return data; })
      .finally(() => { inflight = null; });
    return inflight;
  }

  // A few searches at once is plenty — each is a set of real graph queries; a
  // click-happy tab must not pile them up. (Suggests are single index reads
  // and go uncapped.)
  let searching = 0;

  const jsonAnswer = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  /** Common validation: repo must be on the instance; q sane. Returns the
   *  repo's graph database id, or null after answering the request itself. */
  async function checkRepoAndQuery(req: http.IncomingMessage, res: http.ServerResponse, maxLen: number): Promise<{ db: string; q: string } | null> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const repo = (url.searchParams.get('repo') ?? '').trim();
    const q = (url.searchParams.get('q') ?? '').trim();
    if (!q || q.length > maxLen) { jsonAnswer(res, 400, { error: `Give a query of 1–${maxLen} characters.` }); return null; }
    const row = (await snapshot()).repos.find((r) => r.identity.repoId === repo);
    if (!row) { jsonAnswer(res, 400, { error: `Unknown repo: ${repo || '(none given)'}` }); return null; }
    return { db: row.identity.graphDatabase, q };
  }

  async function handleSearch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!opts.search) { jsonAnswer(res, 501, { error: 'Code search is not available on this server.' }); return; }
    const target = await checkRepoAndQuery(req, res, 200);
    if (!target) return;
    const rawOffset = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('offset');
    const offset = Math.min(500, Math.max(0, Math.trunc(Number(rawOffset ?? 0)) || 0));
    if (searching >= 6) { jsonAnswer(res, 429, { error: 'Too many searches at once — try again in a moment.' }); return; }
    searching++;
    try {
      jsonAnswer(res, 200, await opts.search(target.db, target.q, offset));
    } catch (err) {
      jsonAnswer(res, 200, { error: `Search failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      searching--;
    }
  }

  async function handleFile(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!opts.fileView) { jsonAnswer(res, 501, { error: 'File view is not available on this server.' }); return; }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const repo = (url.searchParams.get('repo') ?? '').trim();
    const path = (url.searchParams.get('path') ?? '').trim();
    const symbol = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
    if (!path || path.length > 512) { jsonAnswer(res, 400, { error: 'Give a file path.' }); return; }
    const row = (await snapshot()).repos.find((r) => r.identity.repoId === repo);
    if (!row) { jsonAnswer(res, 400, { error: `Unknown repo: ${repo || '(none given)'}` }); return; }
    try {
      jsonAnswer(res, 200, await opts.fileView(row.identity.graphDatabase, path, symbol));
    } catch (err) {
      jsonAnswer(res, 200, { error: `Could not load the file: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  async function handleSuggest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!opts.suggest) { jsonAnswer(res, 501, { error: 'Suggestions are not available on this server.' }); return; }
    const target = await checkRepoAndQuery(req, res, 100);
    if (!target) return;
    try {
      jsonAnswer(res, 200, { items: await opts.suggest(target.db, target.q) });
    } catch {
      jsonAnswer(res, 200, { items: [] }); // typeahead: silence beats an error
    }
  }

  async function handleGraph(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!opts.graph) { jsonAnswer(res, 501, { error: 'The graph view is not available on this server.' }); return; }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const repo = (url.searchParams.get('repo') ?? '').trim();
    const id = (url.searchParams.get('id') ?? '').trim();
    const q = (url.searchParams.get('q') ?? '').trim();
    if ((!id && !q) || id.length > 128 || q.length > 200) { jsonAnswer(res, 400, { error: 'Give a symbol (q) or a node id.' }); return; }
    const row = (await snapshot()).repos.find((r) => r.identity.repoId === repo);
    if (!row) { jsonAnswer(res, 400, { error: `Unknown repo: ${repo || '(none given)'}` }); return; }
    try {
      jsonAnswer(res, 200, await opts.graph(row.identity.graphDatabase, id ? { nodeId: id } : { symbol: q }));
    } catch (err) {
      jsonAnswer(res, 200, { error: `Graph failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  async function handleHint(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!opts.hint) { jsonAnswer(res, 501, { error: 'Hints are not available on this server.' }); return; }
    const repo = (new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('repo') ?? '').trim();
    const row = (await snapshot()).repos.find((r) => r.identity.repoId === repo);
    if (!row) { jsonAnswer(res, 400, { error: `Unknown repo: ${repo || '(none given)'}` }); return; }
    try {
      jsonAnswer(res, 200, await opts.hint(row.identity.graphDatabase));
    } catch {
      jsonAnswer(res, 200, { symbol: null }); // a placeholder is never worth an error
    }
  }

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/api/search') { void handleSearch(req, res); return; }
    if (path === '/api/suggest') { void handleSuggest(req, res); return; }
    if (path === '/api/file') { void handleFile(req, res); return; }
    if (path === '/api/graph') { void handleGraph(req, res); return; }
    if (path === '/api/hint') { void handleHint(req, res); return; }
    void handle(req, res, snapshot, !!opts.search);
  });

  return new Promise<DashboardHandle>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : opts.port;
      resolve({
        server,
        port,
        url: `http://${host}:${port}/`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  snapshot: () => Promise<PortalData>,
  searchable: boolean,
): Promise<void> {
  const url = (req.url ?? '/').split('?')[0];
  try {
    if (url === '/api/state.json') {
      const data = await snapshot();
      const body = JSON.stringify({ ...data, signature: portalSignature(data) });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }
    if (url === '/' || url === '/index.html') {
      const data = await snapshot();
      const html = renderPortal(data, { live: true, search: searchable });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  } catch (err) {
    // The graph is unreachable / mis-configured — say so plainly rather than
    // hanging the browser.
    const msg = err instanceof Error ? err.message : String(err);
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`SpannerCG dashboard could not reach the remote codebase knowledge: ${msg}`);
  }
}
