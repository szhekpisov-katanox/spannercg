/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Portal renderer — PURE: `PortalData` → a self-contained HTML string (inline
 * CSS/JS, no external assets, theme-aware). No Spanner, no I/O, so the whole
 * page is snapshot-testable. The dashboard server and `status --html` both
 * render the exact same output.
 *
 * Copy matches the CLI's plain-language voice: the shared graph is "remote
 * codebase knowledge", `scip` edges are "compiler-verified", and the section
 * questions ("Is this current?", "How much can I trust the answers?") are the
 * ones a user actually asks. Brand is SpannerCG throughout.
 */

import { createHash } from 'crypto';
import { formatSpannerBackendLabel, isOmniConfig } from '../db/connection-profile';
import { bytesLabel, countLabel, repoLabel } from './metrics';
import type { PortalData, RepoConnection, RepoStatus, RepoSummary, RpcPlace } from './types';

function esc(s: string | null | undefined): string {
  if (s == null) return '';
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

const STATUS_META: Record<RepoStatus, { label: string; meaning: string }> = {
  indexing: { label: 'Indexing', meaning: 'a run is in progress right now' },
  healthy: { label: 'Healthy', meaning: 'up to date and serving' },
  stale: { label: 'Stale', meaning: 'committed, but old or behind the branch' },
  failed: { label: 'Failed', meaning: 'the last run ended in an error' },
  never: { label: 'Not indexed', meaning: 'no completed index yet' },
  wedged: { label: 'Wedged', meaning: 'a run is stuck — its heartbeat expired' },
};

/** Problems first, then freshest activity. */
const STATUS_ORDER: RepoStatus[] = ['wedged', 'failed', 'indexing', 'stale', 'healthy', 'never'];

function pctLabel(n: number | null): string {
  return n == null ? '—' : `${n}%`;
}

function metric(value: string, label: string, opts: { emphasis?: boolean; tip?: string } = {}): string {
  // A hover tip on a metric opens DOWNWARD (metrics sit near the card top, and
  // the card is overflow:hidden — an upward bubble would clip) and centered.
  const tipCls = opts.tip ? ' tip tip-d tip-c' : '';
  const tipAttr = opts.tip ? ` data-tip="${esc(opts.tip)}"` : '';
  return `<div class="metric${opts.emphasis ? ' metric-emph' : ''}${tipCls}"${tipAttr}>`
    + `<span class="metric-val">${esc(value)}</span><span class="metric-lbl">${esc(label)}</span></div>`;
}

function statusChip(status: RepoStatus, count?: number): string {
  const m = STATUS_META[status];
  const n = count == null ? '' : `<span class="chip-n">${count}</span>`;
  return `<span class="chip chip-${status}" title="${esc(m.meaning)}">${n}${esc(m.label)}</span>`;
}

/** Friendly names for edge provenance — raw values are implementation-speak. */
const PROV_LABEL: Record<string, string> = {
  scip: 'compiler-verified',
  'tree-sitter': 'syntax-matched',
  heuristic: 'synthesized',
};

function provenanceBar(prov: Array<{ provenance: string; count: number }>): string {
  const total = prov.reduce((s, p) => s + p.count, 0);
  if (!total) return '';
  const cls = (p: string) => (p === 'scip' ? 'prov-scip' : p === 'heuristic' ? 'prov-heur' : 'prov-ts');
  const pctOf = (n: number) => `${((n / total) * 100).toFixed(1)}%`;
  const segs = prov.map((p) =>
    `<span class="prov-seg ${cls(p.provenance)}" style="width:${((p.count / total) * 100).toFixed(2)}%"></span>`).join('');
  // A persistent legend beats a hover for discoverability; the instant hover
  // tip carries the conceptual explanation. Same scope as the SCIP-covered
  // metric (calls + references only), so green always equals the headline.
  const legend = prov.map((p) =>
    `<span class="lg-item"><span class="lg-dot ${cls(p.provenance)}"></span>${esc(PROV_LABEL[p.provenance] ?? p.provenance)} `
    + `${pctOf(p.count)} <span class="lg-n">(${countLabel(p.count)})</span></span>`).join('');
  const TIP = 'How the call and reference relationships were established: compiler-verified comes from the SCIP '
    + 'artifact, syntax-matched from name resolution over the parse tree, synthesized bridges dynamic dispatch. '
    + 'Structural links (containment, imports) are excluded — a compiler index cannot produce them.';
  return `<div class="prov-wrap tip tip-d" data-tip="${esc(TIP)}"><div class="prov-bar">${segs}</div>`
    + `<div class="prov-legend">${legend}</div></div>`;
}

function kindList(rows: Array<{ kind?: string; language?: string; count?: number; files?: number }>, max = 6): string {
  const items = rows.slice(0, max).map((r) => {
    const name = r.kind ?? r.language ?? '?';
    const n = r.count ?? r.files ?? 0;
    return `<li><span class="kind-name">${esc(name)}</span><span class="kind-n">${countLabel(n)}</span></li>`;
  }).join('');
  return `<ul class="kinds">${items}</ul>`;
}

/** UTC wall-clock, minute precision — matches the page's "snapshot … UTC". */
function fmtUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

/** What each pipeline stage does — hover help for the run strip. PENDING/DONE
 *  are self-evident; the two upload stages are not, so they carry a tip. */
const STAGE_TIPS: Record<string, string> = {
  PUSH_GRAPH: "Uploads the code graph — every symbol and the relationships between them — into this repo's own graph database.",
  PUSH_REGISTRY: 'Registers the repo in the shared registry and uploads its symbol catalog (definitions + references) so other repos can resolve symbols across to it.',
};

function timelineStrip(repo: RepoSummary): string {
  const job = repo.jobs.find((j) => j.timeline && j.timeline.length) ?? repo.jobs[0];
  if (!job) return '<p class="muted">No runs recorded yet.</p>';
  const steps = job.timeline && job.timeline.length
    ? job.timeline.map((t) => t.toState)
    : [job.state];
  const failed = job.state === 'FAILED' || job.state === 'ABANDONED';
  const dots = steps.map((s, i) => {
    const last = i === steps.length - 1;
    const cls = last && failed ? 'step-fail' : last && !['DONE'].includes(s) ? 'step-live' : 'step-done';
    const tip = STAGE_TIPS[s];
    const tipCls = tip ? `${cls} tip tip-c` : cls;
    const tipAttr = tip ? ` data-tip="${esc(tip)}"` : '';
    return `<span class="step ${tipCls}"${tipAttr}>${esc(s)}</span>`;
  }).join('<span class="step-arrow">→</span>');
  const dur = job.durationSec != null ? ` · ${job.durationSec}s` : '';
  const err = job.error?.message ? `<div class="job-err">⚠ ${esc(job.error.stage ?? 'error')}: ${esc(job.error.message)}</div>` : '';
  // When it ran: finish time for a completed run, else start time for one still going.
  const stampMs = job.finishedAtMs ?? job.createdAtMs;
  const when = stampMs != null
    ? `<div class="job-when muted">${job.finishedAtMs != null ? 'finished' : 'started'} ${esc(fmtUtc(stampMs))} UTC</div>`
    : '';
  return `<div class="timeline">${dots}</div><div class="job-meta muted">`
    + `${esc(job.kind)} · ${esc(job.targetShaShort)}${dur}${job.worker ? ` · ${esc(job.worker)}` : ''}</div>${when}${err}`;
}

function repoCard(repo: RepoSummary): string {
  const { identity: id, freshness: fr, scale: sc, quality: ql, shape: sh } = repo;
  const langs = id.languages.length ? id.languages.join(', ') : '—';
  const verified = pctLabel(ql.compilerVerifiedPct);
  const resolved = pctLabel(ql.refResolutionPct);
  const heartbeat = fr.activeHeartbeatAgeSec != null ? ` · heartbeat ${fr.activeHeartbeatAgeSec}s ago` : '';
  const dominant = sh.dominantFile
    ? `<div class="detail-row"><span class="detail-k">Busiest file</span><span class="detail-v mono">${esc(sh.dominantFile.path)} <span class="muted">(${countLabel(sh.dominantFile.edgeCount)} edges)</span></span></div>`
    : '';
  // One row: the count, a hover tip explaining what lands in this bucket, and
  // — when we have them — the biggest contributors folded behind a native
  // <details> so the list is one click away without widening the panel.
  const GAPS_TIP =
    'References to names with no definition inside this graph — typically standard-library calls, ' +
    'macros that expand away before compilation, test-framework asserts, and APIs outside the indexed ' +
    'set. A high count is normal, especially for C.';
  let unresolved = '';
  if (ql.unresolvedRefs != null && ql.unresolvedRefs > 0) {
    const label = `<span class="detail-k tip" data-tip="${esc(GAPS_TIP)}">Unresolved references<span class="info-tip">?</span></span>`;
    // The count is OCCURRENCES; the distinct-name count shows how few unique
    // symbols drive it (a handful recur thousands of times).
    const distinctHead = ql.unresolvedDistinct != null
      ? `<div class="gaps-head muted">${countLabel(ql.unresolvedDistinct)} distinct names · top ${ql.topUnresolvedRefs.length} by occurrences</div>`
      : '';
    const value = ql.topUnresolvedRefs.length > 0
      ? `<details class="gaps"><summary>${countLabel(ql.unresolvedRefs)}</summary>${distinctHead}<div class="gaps-list">${ql.topUnresolvedRefs
          .map((r) => `<div><span class="mono">${esc(r.name)}</span> <span class="muted">×${countLabel(r.count)}</span></div>`)
          .join('')}</div></details>`
      : countLabel(ql.unresolvedRefs);
    unresolved = `<div class="detail-row">${label}<span class="detail-v">${value}</span></div>`;
  }

  return `<article class="card card-${repo.status}">
  <header class="card-head">
    <div class="card-title">
      <span class="status-dot dot-${repo.status}"></span>
      <span class="repo-id">${esc(id.repoId)}</span>
      ${statusChip(repo.status)}
    </div>
    <div class="card-sub muted">${esc(langs)}${fr.ageLabel ? ` · indexed ${esc(fr.ageLabel)}` : ''}${heartbeat}</div>
  </header>
  <div class="metrics">
    ${metric(countLabel(sc.nodes), 'symbols')}
    ${metric(countLabel(sc.edges), 'relationships')}
    ${metric(countLabel(sc.files), 'files')}
    ${metric(verified, 'SCIP-covered relationships', { emphasis: true, tip: 'Of the call and reference relationships — the only kinds a compiler index produces — the share covered by the SCIP index rather than inferred from syntax. Structural edges (containment, imports, inheritance) are excluded: SCIP never emits them, so counting them would only understate coverage.' })}
    ${metric(resolved, 'refs resolved')}
  </div>
  ${provenanceBar(ql.edgesByProvenance)}
  <details class="card-detail">
    <summary>Details</summary>
    <div class="detail-grid">
      <div class="detail-col">
        <h4>Identity</h4>
        <div class="detail-row"><span class="detail-k">Graph database</span><span class="detail-v mono">${esc(id.graphDatabase)}</span></div>
        <div class="detail-row"><span class="detail-k">Branch</span><span class="detail-v mono">${esc(id.defaultBranch ?? '—')}</span></div>
        <div class="detail-row"><span class="detail-k">Indexed commit</span><span class="detail-v mono">${esc(fr.headShaShort ?? '—')}</span></div>
        <div class="detail-row"><span class="detail-k">Extractor</span><span class="detail-v mono">${esc(id.extractorVersion ?? '—')} · ${esc(id.artifactPolicy)}</span></div>
        ${dominant}
        ${unresolved}
      </div>
      <div class="detail-col">
        <h4>What's in it</h4>
        <div class="shape-cols">
          <div><h5>Symbols</h5>${kindList(sh.nodesByKind)}</div>
          <div><h5>Relationships</h5>${kindList(sh.edgesByKind)}</div>
        </div>
      </div>
    </div>
    <h4 class="tl-h">Latest run</h4>
    ${timelineStrip(repo)}
  </details>
</article>`;
}

const plural = (n: number, noun: string): string => `${countLabel(n)} ${noun}${n === 1 ? '' : 's'}`;

function connectionRow(c: RepoConnection): string {
  const files = (places: RpcPlace[]): string =>
    `<div class="mono">${places.map((p) => `<div>${esc(p.file)}${p.line === null ? '' : `:${p.line}`}</div>`).join('')}</div>`;
  let service = '';
  const rows = c.methods.map((m) => {
    const head = m.service === service ? '' : `<div class="conn-svc">${esc(m.service)}</div>`;
    service = m.service;
    return `${head}<div class="conn-rpc"><div>${esc(m.method)}</div>${files(m.callers)}<div class="muted">→</div>${files(m.handlers)}</div>`;
  }).join('');
  const more = c.methodCount - c.methods.length;
  return `<details class="conn">
    <summary><span class="conn-pair">${esc(repoLabel(c.caller))} → ${esc(repoLabel(c.implementer))}</span><span class="muted">${plural(c.methodCount, 'method')} in ${plural(c.serviceCount, 'service')}</span></summary>
    ${rows}${more > 0 ? `<div class="muted">and ${countLabel(more)} more</div>` : ''}
  </details>`;
}

function connectionsPanel(data: PortalData): string {
  const { connections } = data;
  if (connections === undefined || data.repos.length < 2) return '';
  let body: string;
  if (connections === null) {
    body = '<div class="muted">Connections could not be read.</div>';
  } else if (connections.length === 0) {
    // Never say that the repos are unconnected: we cannot know that.
    body = '<div class="muted">No gRPC links between these repos yet. Both repos must be Go or Kotlin, indexed with SCIP, and synced since this feature was added.</div>';
  } else {
    body = connections.map(connectionRow).join('\n');
  }
  return `<details class="conns" open>
    <summary><h2>Connections between repos</h2></summary>
    <p class="muted">gRPC calls, matched by service and method name. Test files are left out.</p>
    ${body}
  </details>`;
}

/** Changes only when the MEANINGFUL state does (a repo's status, size or
 *  latest job, or the connections), never on the snapshot timestamp or a
 *  ticking heartbeat. The open page reloads when it changes. */
export function portalSignature(data: PortalData): string {
  const repos = data.repos.map((r) => [
    r.identity.repoId, r.status, r.scale.nodes, r.scale.edges, r.scale.files,
    r.freshness.headShaShort, r.jobs[0]?.jobId, r.jobs[0]?.state,
  ]);
  return createHash('sha256').update(JSON.stringify([repos, data.connections])).digest('hex').slice(0, 16);
}

const STYLE = `
:root{
  --bg:#f6f7f9; --surface:#ffffff; --surface-2:#f0f2f5; --border:#e2e6ec;
  --ink:#1a2230; --muted:#6a7688; --accent:#0e8a8a; --accent-ink:#0a6f6f;
  --ok:#1a9a5b; --info:#2563c9; --warn:#c07a10; --bad:#d33a3a; --none:#8b95a6;
  --shadow:0 1px 2px rgba(20,30,50,.06),0 2px 8px rgba(20,30,50,.05);
}
/* Deliberately a single light look (maintainer decision 2026-08-25): the
 * portal always renders the light palette, ignoring OS dark preference. */
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);
  font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  -webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em}
.muted{color:var(--muted)}
.wrap{max-width:1180px;margin:0 auto;padding:28px 22px 60px}
header.top{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin-bottom:4px}
.brand{font-size:22px;font-weight:700;letter-spacing:-.01em}
.brand b{color:var(--accent-ink)}
.tagline{color:var(--muted);font-size:13px}
.gen{margin-left:auto;color:var(--muted);font-size:12px}
.explore-bar{display:flex;gap:8px;margin:2px 0 14px}
.explore-bar select,.explore-bar input,.explore-bar button{font:inherit;color:var(--ink);background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:7px 10px}
.explore-bar input{flex:1;min-width:220px}
.explore-bar input::placeholder{color:var(--muted)}
.explore-bar button{cursor:pointer;font-weight:600;color:var(--accent-ink)}
.explore-bar button:disabled{opacity:.55;cursor:default}
.explore-panel{background:var(--surface);border:1px solid var(--border);border-radius:12px;box-shadow:var(--shadow);padding:10px 14px;margin:0 0 16px}
.explore-head{display:flex;align-items:center;justify-content:space-between;font-size:12.5px}
.explore-close{background:none;border:none;color:var(--muted);font-size:16px;cursor:pointer;padding:0 2px}
.ac-wrap{position:relative;flex:1;display:flex}
.ac-wrap input{width:100%}
.ac{position:absolute;top:calc(100% + 4px);left:0;right:0;background:var(--surface);border:1px solid var(--border);border-radius:10px;box-shadow:var(--shadow);z-index:40;max-height:320px;overflow:auto}
.ac-item{display:flex;justify-content:space-between;gap:14px;padding:7px 12px;cursor:pointer;font-size:13px}
.ac-item.ac-cur,.ac-item:hover{background:var(--surface-2)}
.ac-meta{color:var(--muted);font-size:11.5px;white-space:nowrap}
.cs-results{margin:8px 0 2px;max-height:66vh;overflow:auto}
.cs-none{padding:6px 2px}
.cs-file{margin:0 0 14px}
.cs-path{display:flex;align-items:center;gap:10px;margin:0 0 6px}
.cs-fname{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13.5px;font-weight:700;color:var(--accent-ink);cursor:pointer}
.cs-fname:hover{text-decoration:underline}
.cs-fname::after{content:" \\2197";font-size:11px;color:var(--muted);font-weight:400}
.cs-path .muted{font-size:12px}
.cs-def{background:var(--accent);color:#fff;border-radius:5px;font-size:10.5px;padding:1px 7px;letter-spacing:.02em}
.cs-block{border:1px solid var(--border);border-radius:8px;background:var(--surface-2);margin:0 0 8px;overflow-x:auto;font:12.3px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:4px 0;cursor:pointer}
.cs-block:hover{border-color:var(--accent)}
.cs-line{display:flex;white-space:pre}
.cs-line.cs-hit{background:#fdf6dd}
.cs-line.cs-jump{outline:2px solid var(--accent);outline-offset:-2px}
.cs-n{flex:0 0 auto;min-width:46px;text-align:right;padding:0 10px;margin-right:10px;color:var(--muted);user-select:none;border-right:1px solid var(--border)}
.cs-c mark{background:#ffe08a;color:inherit;border-radius:3px;padding:0 1px}
.cs-more{display:block;margin:2px auto 4px;font:inherit;font-weight:600;color:var(--accent-ink);background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:6px 16px;cursor:pointer}
.cs-more[hidden]{display:none}
.cs-more:disabled{color:var(--muted);cursor:default;opacity:.75}
.tk-c{color:#6a8759;font-style:italic}
.tk-s{color:#a1553a}
.tk-k{color:#3b5bb5;font-weight:600}
.tk-n{color:#0e7a7a}
.tk-p{color:#7a4fb5}
.modal-back{position:fixed;inset:0;background:rgba(20,30,50,.45);z-index:100;display:flex;align-items:center;justify-content:center;padding:28px}
.modal-back[hidden]{display:none}
.modal{background:var(--surface);border:1px solid var(--border);border-radius:12px;box-shadow:0 8px 40px rgba(0,0,0,.28);width:min(1080px,94vw);height:min(88vh,940px);display:flex;flex-direction:column;overflow:hidden}
.modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid var(--border);font-weight:650;font-size:13.5px}
.modal-body{overflow:auto;flex:1;font:12.3px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:6px 0}
.cs-tabs{display:flex;gap:2px;margin:8px 0 0;border-bottom:1px solid var(--border)}
.cs-tab{font:inherit;font-size:12.5px;font-weight:600;color:var(--muted);background:none;border:none;border-bottom:2px solid transparent;padding:6px 12px;cursor:pointer}
.cs-tab-on{color:var(--accent-ink);border-bottom-color:var(--accent)}
.cs-graph{position:relative}
.cs-gnote{font-size:11.5px;margin:8px 2px 2px}
.cs-graph-wrap{overflow:auto;height:56vh;min-height:280px;margin:6px 0 2px}
.cs-gzoom{position:absolute;right:14px;bottom:14px;display:flex;flex-direction:column;gap:6px;z-index:55}
.cs-gzoom button{width:32px;height:32px;font:600 15px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--accent-ink);background:var(--surface);border:1px solid var(--border);border-radius:8px;cursor:pointer;box-shadow:var(--shadow)}
.cs-gzoom button:hover{border-color:var(--accent)}
.cs-graph-wrap .gn{cursor:pointer}
.cs-graph-wrap .gn rect{fill:var(--surface-2);stroke:var(--border);stroke-width:1}
.cs-graph-wrap .gn:hover rect{stroke:var(--accent)}
.cs-graph-wrap .gn-root rect{fill:#e9f6f4;stroke:var(--accent);stroke-width:1.5}
.cs-graph-wrap .gt1{font:600 12px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;fill:var(--ink)}
.cs-graph-wrap .gt2{font:10.5px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;fill:var(--muted)}
.cs-graph-wrap .ge{fill:none;stroke:#8b95a6;stroke-width:1.2;opacity:.7}
.cs-graph-wrap .ge-x{stroke-dasharray:4 3}
.cs-gtip{position:absolute;z-index:60;background:var(--surface);border:1px solid var(--border);border-radius:10px;box-shadow:var(--shadow);padding:8px 10px;max-width:580px;overflow:hidden;font:11.8px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;pointer-events:none}
.cs-gtip-h{font-weight:700;margin:0 0 4px;color:var(--accent-ink);font-size:11.5px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.cs-gmenu{position:absolute;z-index:70;background:var(--surface);border:1px solid var(--border);border-radius:10px;box-shadow:var(--shadow);display:flex;flex-direction:column;min-width:160px;overflow:hidden}
.cs-gmenu[hidden]{display:none}
.cs-gmenu button{font:inherit;font-size:12.5px;text-align:left;background:none;border:none;padding:8px 12px;cursor:pointer;color:var(--ink)}
.cs-gmenu button:hover{background:var(--surface-2)}
.cs-gmenu button:disabled{color:var(--muted);cursor:default}
.inst-bar{display:flex;gap:22px;flex-wrap:wrap;align-items:center;
  background:var(--surface);border:1px solid var(--border);border-radius:12px;
  padding:14px 18px;margin:16px 0 8px;box-shadow:var(--shadow)}
.inst-id{font-weight:600}.inst-id .mono{font-weight:400;color:var(--muted)}
.inst-metrics{display:flex;gap:20px;margin-left:auto;flex-wrap:wrap}
.health{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 22px}
.metric{display:flex;flex-direction:column;gap:1px}
.metric-val{font-size:17px;font-weight:650}
.metric-lbl{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.03em;max-width:120px;line-height:1.25}
.metric-emph .metric-val{color:var(--accent-ink)}
.chip{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;
  padding:2px 9px;border-radius:999px;border:1px solid transparent;white-space:nowrap}
.chip-n{font-variant-numeric:tabular-nums;opacity:.85}
.chip-healthy{color:var(--ok);background:color-mix(in srgb,var(--ok) 14%,transparent);border-color:color-mix(in srgb,var(--ok) 30%,transparent)}
.chip-indexing{color:var(--info);background:color-mix(in srgb,var(--info) 14%,transparent);border-color:color-mix(in srgb,var(--info) 30%,transparent)}
.chip-stale{color:var(--warn);background:color-mix(in srgb,var(--warn) 15%,transparent);border-color:color-mix(in srgb,var(--warn) 32%,transparent)}
.chip-failed,.chip-wedged{color:var(--bad);background:color-mix(in srgb,var(--bad) 14%,transparent);border-color:color-mix(in srgb,var(--bad) 32%,transparent)}
.chip-never{color:var(--none);background:color-mix(in srgb,var(--none) 14%,transparent);border-color:color-mix(in srgb,var(--none) 30%,transparent)}
.conns{background:var(--surface);border:1px solid var(--border);border-radius:12px;box-shadow:var(--shadow);padding:14px 18px;margin:0 0 22px}
.conns>summary{cursor:pointer;list-style:none}
.conns>summary::-webkit-details-marker{display:none}
.conns h2{margin:0;font-size:15px;font-weight:650}
.conns h2::before{content:"▸ ";color:var(--muted)}
.conns[open] h2::before{content:"▾ "}
.conns p{margin:0 0 8px;font-size:12.5px}
.conn{border-top:1px solid var(--border);padding:7px 0;font-size:13px}
.conn summary{cursor:pointer;display:flex;gap:4px 14px;flex-wrap:wrap;list-style:none}
.conn summary::-webkit-details-marker{display:none}
.conn-pair{font-weight:600;overflow-wrap:anywhere}
.conn-pair::before{content:"▸ ";color:var(--muted)}
.conn[open] .conn-pair::before{content:"▾ "}
.conn summary .muted{margin-left:auto}
.conn-svc{font-weight:600;margin:9px 0 2px 16px}
.conn-rpc{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr) 14px minmax(0,2fr);gap:10px;padding:2px 0 2px 32px;overflow-wrap:anywhere}
.conn>.muted:last-child{margin:6px 0 0 32px}
.cards{display:grid;gap:14px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:12px;
  padding:16px 18px;box-shadow:var(--shadow);position:relative;overflow:hidden}
.card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--none)}
.card-healthy::before{background:var(--ok)} .card-indexing::before{background:var(--info)}
.card-stale::before{background:var(--warn)} .card-failed::before,.card-wedged::before{background:var(--bad)}
.card-head{display:flex;flex-direction:column;gap:2px;margin-bottom:12px}
.card-title{display:flex;align-items:center;gap:9px}
.status-dot{width:9px;height:9px;border-radius:50%;background:var(--none);flex:0 0 auto}
.dot-healthy{background:var(--ok)} .dot-indexing{background:var(--info);animation:pulse 1.6s infinite}
.dot-stale{background:var(--warn)} .dot-failed,.dot-wedged{background:var(--bad)}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){.dot-indexing{animation:none}}
.repo-id{font-weight:650;font-size:15px}
.card-sub{font-size:12.5px}
.metrics{display:flex;gap:26px;flex-wrap:wrap;margin:2px 0 12px}
.prov-wrap{margin-bottom:6px}
.prov-bar{display:flex;height:6px;border-radius:4px;overflow:hidden;background:var(--surface-2);margin-bottom:5px}
.prov-seg{display:block;height:100%}
.prov-scip{background:var(--ok)} .prov-ts{background:var(--info)} .prov-heur{background:var(--warn)}
.prov-legend{display:flex;gap:16px;flex-wrap:wrap;font-size:11px;color:var(--muted)}
.lg-item{white-space:nowrap}
.lg-dot{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:5px;vertical-align:0}
.lg-n{opacity:.75}
.card-detail{margin-top:8px;border-top:1px solid var(--border);padding-top:8px}
.card-detail summary{cursor:pointer;color:var(--accent-ink);font-weight:600;font-size:12.5px;list-style:none}
.card-detail summary::-webkit-details-marker{display:none}
.card-detail summary::before{content:"▸ ";color:var(--muted)}
.card-detail[open] summary::before{content:"▾ "}
.detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:22px;margin-top:12px}
.detail-col h4,.tl-h{margin:0 0 8px;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.detail-row{display:flex;justify-content:space-between;gap:12px;padding:2px 0;font-size:13px;border-bottom:1px dotted var(--border)}
.detail-k{color:var(--muted)} .detail-v{text-align:right}
.info-tip{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-left:6px;border:1px solid var(--border);border-radius:50%;font-size:10px;line-height:1;color:var(--muted);cursor:help;vertical-align:1px}
/* Styled hover tip — instant (0.1s), not the browser's ~1s native title delay.
   Opens upward within the card (the card is overflow:hidden, so it must stay in
   bounds). Default anchors the bubble's left edge to the target (for left-column
   labels); .tip-c centers it over the target (for mid-row items like the run
   stages, so it doesn't run off the card's right edge). */
.tip{position:relative;cursor:help}
.tip::after{content:attr(data-tip);position:absolute;bottom:calc(100% + 8px);left:0;width:max-content;max-width:300px;white-space:normal;text-align:left;background:var(--surface-2);color:var(--ink);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-size:12px;line-height:1.45;font-weight:400;box-shadow:var(--shadow);z-index:30;pointer-events:none;opacity:0;visibility:hidden;transition:opacity .12s ease,visibility .12s ease}
.tip:hover::after{opacity:1;visibility:visible;transition-delay:.1s}
.tip.tip-c::after{left:50%;transform:translateX(-50%)}
.tip.tip-d::after{top:calc(100% + 8px);bottom:auto}
.gaps-head{font-size:11.5px;margin:3px 0 2px}
.gaps summary{cursor:pointer;list-style:none;display:inline}
.gaps summary::-webkit-details-marker{display:none}
.gaps summary::after{content:" ▸";color:var(--muted)}
.gaps[open] summary::after{content:" ▾"}
.gaps-list{margin-top:4px;display:flex;flex-direction:column;gap:1px}
.gaps-list div{white-space:nowrap}
.shape-cols{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.shape-cols h5{margin:0 0 4px;font-size:11px;color:var(--muted);font-weight:600}
.kinds{list-style:none;margin:0;padding:0}
.kinds li{display:flex;justify-content:space-between;font-size:12.5px;padding:1px 0}
.kind-name{color:var(--ink)} .kind-n{color:var(--muted)}
.tl-h{margin-top:16px}
.timeline{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-bottom:5px}
.step{font-size:11px;font-family:ui-monospace,monospace;padding:2px 7px;border-radius:5px;
  background:var(--surface-2);color:var(--muted);border:1px solid var(--border)}
.step-done{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 30%,transparent)}
.step-live{color:var(--info);border-color:color-mix(in srgb,var(--info) 30%,transparent)}
.step-fail{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 32%,transparent)}
.step-arrow{color:var(--muted);font-size:11px}
.job-meta{font-size:12px} .job-err{color:var(--bad);font-size:12.5px;margin-top:5px}
.job-when{font-size:11.5px;margin-top:2px}
.step.tip{text-decoration:underline dotted;text-underline-offset:2px}
.empty{text-align:center;color:var(--muted);padding:50px 0}
footer{margin-top:34px;color:var(--muted);font-size:12px;text-align:center}
@media (max-width:640px){.conn-rpc{grid-template-columns:1fr;gap:0}.detail-grid,.shape-cols{grid-template-columns:1fr}.inst-metrics{margin-left:0}}
`;

/** Render the full portal page from a snapshot. Self-contained HTML. */
export function renderPortal(data: PortalData, opts: { live?: boolean; search?: boolean } = {}): string {
  const inst = data.instance;
  const genIso = new Date(data.generatedAtMs).toISOString().replace('T', ' ').slice(0, 19); // seconds — the live clock

  const health = STATUS_ORDER
    .filter((s) => inst.reposByStatus[s] > 0)
    .map((s) => statusChip(s, inst.reposByStatus[s]))
    .join('') || '<span class="muted">no repositories yet</span>';

  const sortedRepos = [...data.repos].sort((a, b) => {
    const d = STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
    if (d !== 0) return d;
    return (b.freshness.indexedAtMs ?? 0) - (a.freshness.indexedAtMs ?? 0);
  });

  const cards = sortedRepos.length
    ? `<div class="cards">${sortedRepos.map(repoCard).join('\n')}</div>`
    : `<div class="empty">No repositories indexed on this instance yet.<br>`
      + `Run <span class="mono">spannercg index</span> from a project to onboard it.</div>`;

  const edition = inst.edition ? ` · ${esc(inst.edition)}` : '';
  const pu = inst.processingUnits != null ? ` · ${inst.processingUnits} PU` : '';

  // Search bar — live dashboard only (the static snapshot has no server to
  // answer /api/search), and only when the server actually wired a runner.
  const searchable = !!opts.live && opts.search !== false && sortedRepos.length > 0;
  const exploreBar = searchable
    ? `<form id="xf" class="explore-bar" autocomplete="off">
    <select id="xr" title="Repository">${sortedRepos.map((r) => `<option value="${esc(r.identity.repoId)}">${esc(r.identity.repoId)}</option>`).join('')}</select>
    <div class="ac-wrap">
      <input id="xq" maxlength="200" placeholder="Search a symbol…" spellcheck="false">
      <div id="xac" class="ac" hidden></div>
    </div>
    <button id="xgo" type="submit">Search</button>
  </form>
  <section id="xp" class="explore-panel" hidden>
    <div class="explore-head"><span id="xs" class="muted"></span><button id="xx" class="explore-close" title="Close">×</button></div>
    <div class="cs-tabs">
      <button id="xtr" class="cs-tab cs-tab-on" type="button">Results</button>
      <button id="xtg" class="cs-tab" type="button">Graph</button>
    </div>
    <div id="xo" class="cs-results"></div>
    <button id="xmore" class="cs-more" hidden></button>
    <div id="xg" class="cs-graph" hidden>
      <div id="xgn" class="muted cs-gnote"></div>
      <div id="xgw" class="cs-graph-wrap"></div>
      <div class="cs-gzoom">
        <button id="xzi" type="button" title="Zoom in">+</button>
        <button id="xzo" type="button" title="Zoom out">−</button>
        <button id="xzf" type="button" title="Fit everything in view">⤢</button>
      </div>
      <div id="xgtip" class="cs-gtip" hidden></div>
      <div id="xgmenu" class="cs-gmenu" hidden></div>
    </div>
  </section>
  <div id="xmodal" class="modal-back" hidden>
    <div class="modal">
      <div class="modal-head"><span id="xmpath" class="mono"></span><button id="xmx" class="explore-close" title="Close (Esc)">×</button></div>
      <div id="xmbody" class="modal-body"></div>
    </div>
  </div>`
    : '';

  const liveJs = opts.live ? `<script>
  (function(){
    // Reload only when the signature (portalSignature) differs from that of the
    // snapshot this page shows, so an open Details panel and the scroll
    // position survive a quiet poll.
    var cur='${portalSignature(data)}';
    async function tick(){
      try{
        var r=await fetch('/api/state.json',{cache:'no-store'});
        if(!r.ok) return;
        if((await r.json()).signature!==cur){
          // Never yank the page out from under an open exploration result.
          var xp=document.getElementById('xp');
          if(xp && !xp.hidden) return;
          location.reload();
        }
      }catch(e){}
    }
    setInterval(tick,5000);
  })();
  (function(){
    var f=document.getElementById('xf'); if(!f) return;
    var q=document.getElementById('xq'), r=document.getElementById('xr'),
        p=document.getElementById('xp'), s=document.getElementById('xs'),
        o=document.getElementById('xo'), ac=document.getElementById('xac'),
        go=document.getElementById('xgo');
    document.getElementById('xx').addEventListener('click',function(){ p.hidden=true; });
    function escHtml(t){return t.replace(/[&<>]/g,function(m){return m==='&'?'&amp;':m==='<'?'&lt;':'&gt;';});}

    // ---- autocomplete (symbol names from the graph, debounced) ----
    var acItems=[], acSel=-1, acTimer=null, acSeq=0;
    function acHide(){ ac.hidden=true; acItems=[]; acSel=-1; }
    function paintSel(){
      var els=ac.querySelectorAll('.ac-item');
      for(var i=0;i<els.length;i++) els[i].className='ac-item'+(i===acSel?' ac-cur':'');
    }
    function acShow(items){
      acItems=items; acSel=-1;
      if(!items.length){ acHide(); return; }
      var h='';
      for(var i=0;i<items.length;i++){
        h+='<div class="ac-item" data-i="'+i+'"><span class="mono">'+escHtml(items[i].name)+'</span>'
          +'<span class="ac-meta">'+escHtml(items[i].kinds.join(', '))+(items[i].count>1?' \\u00b7 '+items[i].count:'')+'</span></div>';
      }
      ac.innerHTML=h; ac.hidden=false;
    }
    function pick(i){ if(i<0||i>=acItems.length) return; q.value=acItems[i].name; acHide(); run(); }
    ac.addEventListener('mousedown',function(e){
      var el=e.target.closest('.ac-item'); if(!el) return;
      e.preventDefault(); pick(parseInt(el.getAttribute('data-i'),10));
    });
    q.addEventListener('input',function(){
      clearTimeout(acTimer);
      var v=q.value.trim();
      if(v.length<2){ acHide(); return; }
      acTimer=setTimeout(async function(){
        var seq=++acSeq;
        try{
          var res=await fetch('/api/suggest?repo='+encodeURIComponent(r.value)+'&q='+encodeURIComponent(v),{cache:'no-store'});
          var j=await res.json();
          if(seq!==acSeq) return; // a newer keystroke already superseded this
          acShow((j.items||[]).slice(0,10));
        }catch(e){}
      },180);
    });
    q.addEventListener('keydown',function(e){
      if(ac.hidden) return;
      if(e.key==='ArrowDown'){ e.preventDefault(); acSel=Math.min(acSel+1,acItems.length-1); paintSel(); }
      else if(e.key==='ArrowUp'){ e.preventDefault(); acSel=Math.max(acSel-1,0); paintSel(); }
      else if(e.key==='Enter'&&acSel>=0){ e.preventDefault(); pick(acSel); }
      else if(e.key==='Escape'){ acHide(); }
    });
    document.addEventListener('click',function(e){ if(e.target!==q&&!ac.contains(e.target)) acHide(); });

    // Repo-aware placeholder: suggest a symbol people in THIS repo actually
    // use a lot, instead of a fixed example from some other codebase.
    async function loadHint(){
      try{
        var res=await fetch('/api/hint?repo='+encodeURIComponent(r.value),{cache:'no-store'});
        var j=await res.json();
        q.placeholder='Search a symbol'+(j.symbol?' \\u2014 e.g. '+j.symbol:'\\u2026');
      }catch(e){}
    }
    loadHint();
    r.addEventListener('change',loadHint);

    // ---- syntax-aware line rendering (tiny heuristic tokenizer) ----
    var KW={};
    ('if else for while do return break continue switch case default goto static const void int char '
     +'long short unsigned signed float double struct union enum typedef sizeof extern inline volatile '
     +'register function var let new delete typeof class extends import from export async await def '
     +'elif lambda pass raise try except finally with as in not and or is None True False null NULL '
     +'true false this self public private protected').split(' ').forEach(function(k){KW[k]=1;});
    function langOf(path){
      var m=path.toLowerCase().match(/\\.([a-z0-9]+)$/), e=m?m[1]:'';
      if(e==='py') return 'py';
      return 'c'; // C-like comments/strings cover c/h/cpp/js/ts/go/java/rs/lua-ish well enough
    }
    // Split a plain-code span into identifier/number tokens and everything else.
    function words(text,sym,allowKw){
      var parts=text.split(/([A-Za-z_][A-Za-z0-9_]*|[0-9][0-9a-fA-FxXuUlL.]*)/g), h='';
      for(var i=0;i<parts.length;i++){
        var t=parts[i]; if(!t) continue;
        if(i%2===1){
          if(t===sym) h+='<mark>'+escHtml(t)+'</mark>';
          else if(allowKw&&KW[t]===1) h+='<span class="tk-k">'+escHtml(t)+'</span>';
          else if(allowKw&&/^[0-9]/.test(t)) h+='<span class="tk-n">'+escHtml(t)+'</span>';
          else h+=escHtml(t);
        } else h+=escHtml(t);
      }
      return h;
    }
    // One line -> HTML. st carries block-comment state across lines.
    function lineHtml(line,st,sym,lang){
      if(lang!=='py'&&!st.c&&/^\\s*#/.test(line)) return '<span class="tk-p">'+words(line,sym,false)+'</span>';
      var h='', i=0, n=line.length, plain='';
      function flush(){ if(plain){ h+=words(plain,sym,true); plain=''; } }
      while(i<n){
        if(st.c){
          var e=line.indexOf('*/',i);
          flush();
          if(e<0){ h+='<span class="tk-c">'+words(line.slice(i),sym,false)+'</span>'; i=n; }
          else { h+='<span class="tk-c">'+words(line.slice(i,e+2),sym,false)+'</span>'; i=e+2; st.c=false; }
          continue;
        }
        var ch=line[i], nx=line[i+1];
        if(ch==='/'&&nx==='/'){ flush(); h+='<span class="tk-c">'+words(line.slice(i),sym,false)+'</span>'; i=n; continue; }
        if(lang==='py'&&ch==='#'){ flush(); h+='<span class="tk-c">'+words(line.slice(i),sym,false)+'</span>'; i=n; continue; }
        if(ch==='/'&&nx==='*'){ flush(); st.c=true; continue; }
        if(ch==='"'||ch==="'"){
          var j=i+1;
          while(j<n){ if(line[j]==='\\\\'){ j+=2; continue; } if(line[j]===ch) break; j++; }
          j=Math.min(j+1,n);
          flush(); h+='<span class="tk-s">'+words(line.slice(i,j),sym,false)+'</span>'; i=j; continue;
        }
        plain+=ch; i++;
      }
      flush();
      return h;
    }

    // ---- code search (paginated) ----
    var lastSym='', shown=0, total=0;
    var more=document.getElementById('xmore');
    function filesHtml(files,sym){
      var h='';
      for(var fi=0;fi<files.length;fi++){
        var F=files[fi], lang=langOf(F.path), st={c:false};
        var first=F.blocks.length&&F.blocks[0].matchLines.length?F.blocks[0].matchLines[0]:0;
        h+='<div class="cs-file"><div class="cs-path">'
          +'<span class="cs-fname" data-p="'+escHtml(F.path)+'" data-l="'+first+'" title="Open the full file">'+escHtml(F.path)+'</span>'
          +(F.isDefinition?'<span class="cs-def">definition</span>':'')
          +'<span class="muted">'+F.occurrences+' occurrence'+(F.occurrences===1?'':'s')+'</span></div>';
        for(var bi=0;bi<F.blocks.length;bi++){
          var B=F.blocks[bi], rows='', bl=B.matchLines.length?B.matchLines[0]:B.startLine;
          for(var li=0;li<B.lines.length;li++){
            var ln=B.startLine+li;
            rows+='<div class="cs-line'+(B.matchLines.indexOf(ln)>=0?' cs-hit':'')+'">'
              +'<span class="cs-n">'+ln+'</span><span class="cs-c">'+lineHtml(B.lines[li],st,sym,lang)+'</span></div>';
          }
          h+='<div class="cs-block" data-p="'+escHtml(F.path)+'" data-l="'+bl+'" title="Open the full file at line '+bl+'">'+rows+'</div>';
        }
        h+='</div>';
      }
      return h;
    }
    function updateMore(){
      if(total>shown){
        more.hidden=false; more.disabled=false;
        var left=total-shown;
        more.textContent='More results ('+left+' more file'+(left===1?'':'s')+')';
      } else {
        more.hidden=shown===0; more.disabled=true;
        more.textContent='No more results';
      }
    }
    function header(j,secs){
      var head=j.symbol+' \\u00b7 '+j.totalOccurrences+' occurrence'+(j.totalOccurrences===1?'':'s')
        +' across '+j.totalFiles+' file'+(j.totalFiles===1?'':'s')+' \\u00b7 '+secs+'s';
      if(j.resolvedFrom) head='\\u201c'+j.resolvedFrom+'\\u201d \\u2192 '+head;
      if(j.totalFiles>0) head+=' \\u00b7 click a file or snippet to open it';
      return head;
    }
    async function fetchPage(sym,offset){
      var res=await fetch('/api/search?repo='+encodeURIComponent(r.value)+'&q='+encodeURIComponent(sym)+'&offset='+offset,{cache:'no-store'});
      return res.json();
    }
    async function run(){
      var sym=q.value.trim(); if(!sym) return;
      acHide();
      go.disabled=true; p.hidden=false;
      G=null; xgw.innerHTML=''; xgn.textContent=''; showTab('r'); // stale graph dies with the old query
      s.textContent='searching '+sym+' in '+r.value+'\\u2026'; o.innerHTML=''; more.hidden=true;
      var t0=Date.now();
      try{
        var j=await fetchPage(sym,0);
        if(j.error){ s.textContent=j.error; return; }
        lastSym=j.symbol; shown=j.files.length; total=j.totalFiles;
        s.textContent=header(j,((Date.now()-t0)/1000).toFixed(1));
        if(j.files.length){
          o.innerHTML=filesHtml(j.files,j.symbol);
        }else if(j.sourceUnavailable&&j.definitions&&j.definitions.length){
          var defs=j.definitions.map(function(d){return '<div class="cs-file"><div class="cs-fhead"><span class="cs-badge">definition</span><span class="cs-fname" data-p="'+escHtml(d.path)+'" data-l="'+(d.line||1)+'">'+escHtml(d.path)+':'+(d.line||1)+'</span></div></div>';}).join('');
          o.innerHTML='<div class="muted cs-none">Stored source is not enabled for this repo (symbol-only mode). Showing indexed definitions \\u2014 switch to the Graph tab to inspect callers and references.</div>'+defs;
        }else{
          o.innerHTML='<div class="muted cs-none">No occurrences found'+(j.sourceUnavailable?' \\u2014 stored source is unavailable for this repo':'')+'.</div>';
        }
        updateMore();
      }catch(e){ s.textContent='search failed: '+e; }
      finally{ go.disabled=false; }
    }
    more.addEventListener('click',async function(){
      if(more.disabled||!lastSym) return;
      more.disabled=true; more.textContent='loading\\u2026';
      try{
        var j=await fetchPage(lastSym,shown);
        if(!j.error&&j.files){ o.insertAdjacentHTML('beforeend',filesHtml(j.files,lastSym)); shown+=j.files.length; total=j.totalFiles; }
      }catch(e){}
      updateMore();
    });
    // Native form submit: Enter in the input and the button both land here.
    f.addEventListener('submit',function(e){ e.preventDefault(); run(); });

    // ---- full-file viewer modal ----
    var mb=document.getElementById('xmodal'), mpath=document.getElementById('xmpath'), mbody=document.getElementById('xmbody');
    function closeModal(){ mb.hidden=true; mbody.innerHTML=''; }
    document.getElementById('xmx').addEventListener('click',closeModal);
    mb.addEventListener('click',function(e){ if(e.target===mb) closeModal(); });
    document.addEventListener('keydown',function(e){ if(e.key==='Escape'&&!mb.hidden) closeModal(); });
    async function openFile(path,line){
      mb.hidden=false; mpath.textContent=path;
      mbody.innerHTML='<div class="muted cs-none">loading\\u2026</div>';
      try{
        var res=await fetch('/api/file?repo='+encodeURIComponent(r.value)+'&path='+encodeURIComponent(path)+'&q='+encodeURIComponent(lastSym),{cache:'no-store'});
        var j=await res.json();
        if(j.error||j.content==null){
          mbody.innerHTML='<div class="muted cs-none">'+escHtml(j.error||'No stored source for this file.')+'</div>';
          return;
        }
        var lines=j.content.split('\\n'), lang=langOf(path), st={c:false};
        var marks={}; (j.matchLines||[]).forEach(function(m){marks[m]=1;});
        if(!line&&j.matchLines&&j.matchLines.length) line=j.matchLines[0];
        var cap=Math.min(lines.length,20000), rows='';
        for(var i=0;i<cap;i++){
          var ln=i+1;
          rows+='<div class="cs-line'+(marks[ln]?' cs-hit':'')+'" id="fl-'+ln+'">'
            +'<span class="cs-n">'+ln+'</span><span class="cs-c">'+lineHtml(lines[i],st,lastSym,lang)+'</span></div>';
        }
        if(lines.length>cap||j.truncated) rows+='<div class="muted cs-none">\\u2026 truncated</div>';
        mbody.innerHTML=rows;
        if(line){ var el=document.getElementById('fl-'+line); if(el){ el.scrollIntoView({block:'center'}); el.classList.add('cs-jump'); } }
      }catch(e){ mbody.innerHTML='<div class="muted cs-none">failed: '+escHtml(String(e))+'</div>'; }
    }
    // Click a file name or any snippet block to open the viewer at that spot.
    o.addEventListener('click',function(e){
      var el=e.target.closest('.cs-fname')||e.target.closest('.cs-block');
      if(!el) return;
      openFile(el.getAttribute('data-p'),parseInt(el.getAttribute('data-l'),10)||0);
    });

    // ---- graph tab: reference / call-chain viz ----
    var tabR=document.getElementById('xtr'), tabG=document.getElementById('xtg'),
        xg=document.getElementById('xg'), xgw=document.getElementById('xgw'), xgn=document.getElementById('xgn'),
        gtip=document.getElementById('xgtip'), gmenu=document.getElementById('xgmenu'), menuFor='';
    var G=null; // nodes carry the graph PRIMARY KEY (id) — expansions send it back verbatim
    var GZ=1;   // current zoom; the first build fits everything in view
    function gsvg(){ return xgw.querySelector('svg'); }
    function setZoom(k,fx,fy){
      if(!G||!G.w) return;
      k=Math.max(0.15,Math.min(2.5,k));
      var old=GZ; if(Math.abs(k-old)<0.001) return;
      if(fx==null){ fx=xgw.clientWidth/2; fy=xgw.clientHeight/2; } // default focal: viewport center
      var cx=(xgw.scrollLeft+fx)/old, cy=(xgw.scrollTop+fy)/old;
      GZ=k;
      var el=gsvg();
      if(el){ el.setAttribute('width',String(Math.round(G.w*k))); el.setAttribute('height',String(Math.round(G.h*k))); }
      xgw.scrollLeft=cx*k-fx; xgw.scrollTop=cy*k-fy;
    }
    function fitZoom(){
      if(!G||!G.w) return;
      // A collapsed/not-yet-laid-out viewport must not force minimum zoom.
      if(xgw.clientWidth<80||xgw.clientHeight<80){ GZ=1; }
      else GZ=Math.max(0.15,Math.min((xgw.clientWidth-10)/G.w,(xgw.clientHeight-10)/G.h,1));
      var el=gsvg();
      if(el){ el.setAttribute('width',String(Math.round(G.w*GZ))); el.setAttribute('height',String(Math.round(G.h*GZ))); }
      xgw.scrollLeft=0; xgw.scrollTop=0;
    }
    // Auto-fit tracks the viewport until the user zooms deliberately; the
    // fit button hands control back.
    var GFIT=true;
    document.getElementById('xzi').addEventListener('click',function(){ GFIT=false; setZoom(GZ*1.25); });
    document.getElementById('xzo').addEventListener('click',function(){ GFIT=false; setZoom(GZ/1.25); });
    document.getElementById('xzf').addEventListener('click',function(){ GFIT=true; fitZoom(); });
    window.addEventListener('resize',function(){ if(GFIT&&G&&!xg.hidden) fitZoom(); });
    // Trackpad pinch arrives as a wheel event with ctrlKey set; plain
    // two-finger scrolling stays native (the wrap is a scroll container).
    xgw.addEventListener('wheel',function(e){
      if(!e.ctrlKey) return;
      e.preventDefault();
      GFIT=false;
      var rect=xgw.getBoundingClientRect();
      setZoom(GZ*Math.exp(-e.deltaY*0.01), e.clientX-rect.left, e.clientY-rect.top);
    },{passive:false});
    function showTab(which){
      var res=which==='r';
      tabR.className='cs-tab'+(res?' cs-tab-on':''); tabG.className='cs-tab'+(res?'':' cs-tab-on');
      o.style.display=res?'':'none'; more.style.display=res?'':'none'; xg.hidden=res;
      hideMenu(); gtip.hidden=true;
    }
    tabR.addEventListener('click',function(){ showTab('r'); });
    tabG.addEventListener('click',function(){ showTab('g'); ensureGraph(); });
    function trunc(t,n){ t=String(t||''); return t.length>n?t.slice(0,n-1)+'\\u2026':t; }
    function tailPath(p){ var seg=String(p||'').split('/'); return seg.length>2?'\\u2026/'+seg.slice(-2).join('/'):p; }
    function hideMenu(){ gmenu.hidden=true; menuFor=''; }
    function attach(pid,callers){
      for(var i=0;i<callers.length;i++){
        var c=callers[i];
        if(c.id===pid){ G.nodes[pid].recursive=true; continue; }
        if(G.nodes[c.id]){ G.extra.push([c.id,pid]); continue; } // cycle: link, don't duplicate
        G.nodes[c.id]={id:c.id,name:c.name,fqn:c.qualifiedName,path:c.filePath,line:c.line||1,count:c.count};
        G.fp[c.id]=pid; (G.kids[pid]=G.kids[pid]||(G.kids[pid]=[])).push(c.id);
      }
      G.expanded[pid]=true;
    }
    async function ensureGraph(){
      if(!lastSym){ xgn.textContent='Run a search first.'; return; }
      if(G&&G.sym===lastSym&&G.repo===r.value) return;
      xgn.textContent=''; xgw.innerHTML='<div class="muted cs-none">building graph\\u2026</div>';
      try{
        var res=await fetch('/api/graph?repo='+encodeURIComponent(r.value)+'&q='+encodeURIComponent(lastSym),{cache:'no-store'});
        var j=await res.json();
        if(j.error){ xgw.innerHTML='<div class="muted cs-none">'+escHtml(j.error)+'</div>'; G=null; return; }
        G={mode:j.mode,sym:j.root.name,repo:r.value,rootId:j.root.id,nodes:{},kids:{},fp:{},extra:[],expanded:{}};
        G.nodes[j.root.id]={id:j.root.id,name:j.root.name,fqn:j.root.qualifiedName,path:j.root.filePath,
          line:j.root.line||1,recursive:j.recursive,isRoot:true};
        if(j.mode==='calls'){
          attach(j.root.id,j.callers);
          xgn.textContent='Call chain \\u2014 arrows point from caller to callee. Right-click a caller to expand its own callers; click any node to open its file.'
            +(j.defCount>1?' (Callers aggregated across all '+j.defCount+' definitions of this name.)':'')
            +(j.truncated?' Showing the top callers only.':'');
        } else {
          for(var i=0;i<j.refFiles.length;i++){
            var f=j.refFiles[i], fid='f:'+f.path;
            G.nodes[fid]={id:fid,isFile:true,path:f.path,line:f.line||1,count:f.count,snippet:f.snippet};
            G.fp[fid]=j.root.id; (G.kids[j.root.id]=G.kids[j.root.id]||[]).push(fid);
          }
          G.expanded[j.root.id]=true;
          xgn.textContent='Files referencing this symbol \\u2014 hover a file for the referencing code, click it to open the full file.'
            +(j.defCount>1?' (References aggregated across '+j.defCount+' definitions of this name.)':'')
            +(j.truncated?' Showing the most-referencing files only.':'');
        }
        draw();
        GFIT=true; fitZoom(); // default: everything visible; zoom is the user's from there
      }catch(e){ xgw.innerHTML='<div class="muted cs-none">graph failed: '+escHtml(String(e))+'</div>'; G=null; }
    }
    var GW=250, GH=48, GHF=40, GAPX=90, GAPY=14, GPAD=16;
    function draw(){
      var slots={n:0};
      function place(id,level){
        var nd=G.nodes[id]; nd.level=level;
        var kids=G.kids[id]||[];
        if(!kids.length){ nd.row=slots.n; slots.n+=1; return; }
        var lo=1e9,hi=-1e9;
        for(var i=0;i<kids.length;i++){ place(kids[i],level+1); var rw=G.nodes[kids[i]].row; if(rw<lo)lo=rw; if(rw>hi)hi=rw; }
        nd.row=(lo+hi)/2;
      }
      place(G.rootId,0);
      var maxL=0,maxR=0,ids=Object.keys(G.nodes);
      for(var i=0;i<ids.length;i++){ var nd=G.nodes[ids[i]]; if(nd.level>maxL)maxL=nd.level; if(nd.row>maxR)maxR=nd.row; }
      var rowH=GH+GAPY;
      var wpx=GPAD*2+(maxL+1)*GW+maxL*GAPX, hpx=GPAD*2+(maxR+1)*rowH;
      G.w=wpx; G.h=hpx;
      function nx(nd){ return GPAD+nd.level*(GW+GAPX); }
      function ny(nd){ return GPAD+nd.row*rowH; }
      // viewBox keeps coordinates natural; the rendered width/height carry the
      // zoom, so scaling is a two-attribute update — no re-render.
      var s='<svg width="'+Math.round(wpx*GZ)+'" height="'+Math.round(hpx*GZ)+'" viewBox="0 0 '+wpx+' '+hpx+'" xmlns="http://www.w3.org/2000/svg">'
        +'<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L10,5L0,10z" fill="#8b95a6"/></marker></defs>';
      function edge(fromId,toId,extra){
        var a=G.nodes[fromId], b=G.nodes[toId];
        var x1=nx(a), y1=ny(a)+(a.isFile?GHF:GH)/2, x2=nx(b)+GW, y2=ny(b)+(b.isFile?GHF:GH)/2;
        return '<path class="ge'+(extra?' ge-x':'')+'" marker-end="url(#arr)" d="M'+x1+' '+y1
          +' C'+(x1-GAPX/2)+' '+y1+', '+(x2+GAPX/2)+' '+y2+', '+(x2+2)+' '+y2+'"/>';
      }
      for(i=0;i<ids.length;i++){ var id=ids[i]; if(id!==G.rootId&&G.fp[id]) s+=edge(id,G.fp[id],false); }
      for(i=0;i<G.extra.length;i++) s+=edge(G.extra[i][0],G.extra[i][1],true);
      for(i=0;i<ids.length;i++){
        var n2=G.nodes[ids[i]], x=nx(n2), y=ny(n2);
        if(n2.isFile){
          s+='<g class="gn" data-id="'+escHtml(n2.id)+'" transform="translate('+x+','+y+')">'
            +'<rect width="'+GW+'" height="'+GHF+'" rx="9"/>'
            +'<text x="10" y="17" class="gt1">'+escHtml(trunc(tailPath(n2.path),30))+'</text>'
            +'<text x="10" y="31" class="gt2">'+n2.count+' reference'+(n2.count===1?'':'s')
            +(n2.line?' \\u00b7 first at :'+n2.line:'')+'</text></g>';
        } else {
          var showFqn=n2.fqn&&n2.fqn!==n2.name;
          s+='<g class="gn'+(n2.isRoot?' gn-root':'')+'" data-id="'+escHtml(n2.id)+'" data-fn="1" transform="translate('+x+','+y+')">'
            +'<rect width="'+GW+'" height="'+GH+'" rx="9"/>'
            +'<text x="10" y="16" class="gt1">'+escHtml(trunc(n2.name,28))
            +(n2.count>1?' \\u00d7'+n2.count:'')+(n2.recursive?' \\u21ba':'')+'</text>'
            +(showFqn?'<text x="10" y="29" class="gt2">'+escHtml(trunc(n2.fqn,40))+'</text>':'')
            +'<text x="10" y="'+(showFqn?42:31)+'" class="gt2">'+escHtml(trunc(tailPath(n2.path),36))+':'+n2.line+'</text></g>';
        }
      }
      s+='</svg>';
      xgw.innerHTML=s;
    }
    async function expandNode(id){
      try{
        var res=await fetch('/api/graph?repo='+encodeURIComponent(G.repo)+'&id='+encodeURIComponent(id),{cache:'no-store'});
        var j=await res.json();
        if(j.error){ xgn.textContent=j.error; return; }
        if(j.recursive) G.nodes[id].recursive=true;
        if(!j.callers.length&&!j.recursive){ G.expanded[id]=true; G.nodes[id].noCallers=true; xgn.textContent='No callers found for '+G.nodes[id].name+'.'; draw(); return; }
        attach(id,j.callers);
        if(j.truncated) xgn.textContent='Showing the top callers of '+G.nodes[id].name+' only.';
        var sl=xgw.scrollLeft, st=xgw.scrollTop; // keep the user's viewport + zoom
        draw();
        xgw.scrollLeft=sl; xgw.scrollTop=st;
      }catch(e){ xgn.textContent='expand failed: '+e; }
    }
    xgw.addEventListener('click',function(e){
      hideMenu();
      var g=e.target.closest('.gn'); if(!g||!G) return;
      var nd=G.nodes[g.getAttribute('data-id')]; if(!nd) return;
      openFile(nd.path,nd.line);
    });
    xgw.addEventListener('contextmenu',function(e){
      if(!G||G.mode!=='calls') return;
      var g=e.target.closest('.gn[data-fn="1"]'); if(!g) return;
      e.preventDefault();
      menuFor=g.getAttribute('data-id');
      var done=!!G.expanded[menuFor];
      gmenu.innerHTML='<button type="button" data-act="exp"'+(done?' disabled':'')+'>'
        +(done?'Callers already shown':'Show callers of this')+'</button>'
        +'<button type="button" data-act="open">Open file</button>';
      var xr=xg.getBoundingClientRect();
      gmenu.style.left=Math.min(e.clientX-xr.left, xr.width-170)+'px';
      gmenu.style.top=(e.clientY-xr.top)+'px';
      gmenu.hidden=false;
    });
    gmenu.addEventListener('click',function(e){
      var b=e.target.closest('button'); if(!b||b.disabled){ return; }
      var id=menuFor; hideMenu();
      if(!id||!G.nodes[id]) return;
      if(b.getAttribute('data-act')==='open') openFile(G.nodes[id].path,G.nodes[id].line);
      else expandNode(id);
    });
    document.addEventListener('click',function(e){ if(!gmenu.contains(e.target)) hideMenu(); });
    xgw.addEventListener('mouseover',function(e){
      if(!G||G.mode!=='refs') return;
      var g=e.target.closest('.gn'); if(!g) return;
      var nd=G.nodes[g.getAttribute('data-id')]; if(!nd||!nd.isFile) return;
      if(nd.snippet){
        var st={c:false},lang=langOf(nd.path),rows='';
        for(var i=0;i<nd.snippet.lines.length;i++){
          var ln=nd.snippet.startLine+i;
          rows+='<div class="cs-line'+(nd.snippet.matchLines.indexOf(ln)>=0?' cs-hit':'')+'">'
            +'<span class="cs-n">'+ln+'</span><span class="cs-c">'+lineHtml(nd.snippet.lines[i],st,G.sym,lang)+'</span></div>';
        }
        gtip.innerHTML='<div class="cs-gtip-h">'+escHtml(nd.path)+'</div>'+rows;
      } else {
        gtip.innerHTML='<div class="cs-gtip-h">'+escHtml(nd.path)+'</div><div class="muted">click to open the file</div>';
      }
      var gr=g.getBoundingClientRect(), xr2=xg.getBoundingClientRect();
      gtip.style.left=Math.max(0,Math.min(gr.right-xr2.left+10,xr2.width-580))+'px';
      gtip.style.top=Math.max(0,gr.top-xr2.top)+'px';
      gtip.hidden=false;
    });
    xgw.addEventListener('mouseout',function(e){ if(e.target.closest('.gn')) gtip.hidden=true; });
  })();
</script>` : '';

  const isOmni = isOmniConfig(inst) || inst.backend === 'postgres'; // pg-fork: postgres backend: renders like omni
  const instDisplay = isOmni ? formatSpannerBackendLabel(inst) : inst.instance;
  const instHeaderHtml = isOmni
    ? `<span class="mono">${esc(instDisplay)}</span> <span class="muted mono">/ ${esc(inst.registryDatabase)}</span>${edition}${pu}`
    : `${esc(inst.project ?? '—')} <span class="mono">/ ${esc(inst.instance)}</span>
      <span class="muted mono">/ ${esc(inst.registryDatabase)}</span>${edition}${pu}`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SpannerCG — ${esc(instDisplay)}</title>
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div class="brand">Spanner<b>CG</b></div>
    <div class="tagline">remote codebase knowledge${opts.live ? ' · live' : ''}</div>
    <div class="gen">snapshot ${esc(genIso)} UTC</div>
  </header>

  <div class="inst-bar">
    <div class="inst-id">${instHeaderHtml}</div>
    <div class="inst-metrics">
      ${metric(countLabel(inst.repoCount), 'repositories')}
      ${metric(countLabel(inst.totalNodes), 'symbols')}
      ${metric(countLabel(inst.totalEdges), 'relationships')}
      ${metric(countLabel(inst.totalFiles), 'files')}
      ${inst.totalIndexedBytes > 0 ? metric(bytesLabel(inst.totalIndexedBytes), 'indexed') : ''}
    </div>
  </div>

  ${exploreBar}

  <div class="health">${health}</div>

  ${connectionsPanel(data)}

  ${cards}

  <footer>SpannerCG · one shared knowledge graph of your code, served from ${inst.backend === 'postgres' ? 'PostgreSQL' : 'Cloud Spanner'}.</footer><!-- pg-fork: postgres backend -->
</div>
${liveJs}
</body>
</html>`;
}
