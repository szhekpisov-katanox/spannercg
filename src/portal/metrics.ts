/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Pure metric derivations for the status portal — no Spanner, no I/O, so the
 * portal's judgment calls (is this repo healthy? how old? how trustworthy?)
 * are unit-testable in isolation from the collector.
 */

import type { RepoStatus } from './types';

/** A live job whose heartbeat is older than this (seconds) is treated as
 *  wedged rather than running — matches the takeover window the writer uses. */
export const HEARTBEAT_STALE_SEC = 90;

/** A committed index older than this (ms) is flagged `stale` on age alone,
 *  independent of any git-drift signal. 14 days. */
export const STALE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** Spanner JSON mode returns TIMESTAMP as an ISO string; be liberal. */
export function tsToMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Whole-number percentage, null-safe. Returns null when the denominator is 0
 *  so the portal can render "—" rather than a misleading 0%. */
export function pct(part: number, whole: number): number | null {
  if (!whole || whole <= 0) return null;
  return Math.round((part / whole) * 1000) / 10; // one decimal
}

/** Seconds between two epoch-ms points, null if either is missing. */
export function durationSec(startMs: number | null, endMs: number | null): number | null {
  if (startMs == null || endMs == null) return null;
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

/** Compact humanized age from a past epoch-ms to `now`. */
export function ageLabel(pastMs: number | null, nowMs: number): string | null {
  if (pastMs == null) return null;
  const s = Math.max(0, Math.round((nowMs - pastMs) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d}d ago`;
  return `${Math.round(d / 30)}mo ago`;
}

/** Humanized byte size. */
export function bytesLabel(n: number | null | undefined): string {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  const num = v >= 100 || i === 0 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
  return `${num} ${u[i]}`;
}

/** Grouped-count thousands formatting (10446 → "10,446"). */
export function countLabel(n: number | null | undefined): string {
  if (n == null) return '—';
  return n.toLocaleString('en-US');
}

/** The one judgment the whole home page rests on: a repo's headline status,
 *  from its latest job's state + heartbeat freshness. Terminal states win;
 *  a live non-terminal job is `indexing` unless its heartbeat has expired
 *  (`wedged`); a COMMITTED index is `healthy`, or `stale` past the age gate. */
export function deriveStatus(input: {
  latestState: string | null;
  heartbeatAgeSec: number | null;
  indexedAtMs: number | null;
  nowMs: number;
}): RepoStatus {
  const { latestState, heartbeatAgeSec, indexedAtMs, nowMs } = input;
  if (!latestState) return 'never';
  // Terminal names come from the job ledger: DONE | FAILED | ABANDONED.
  const terminalFail = latestState === 'FAILED' || latestState === 'ABANDONED';
  const committed = latestState === 'DONE';
  if (!committed && !terminalFail) {
    // A non-terminal job is in flight — running vs wedged by heartbeat age.
    if (heartbeatAgeSec != null && heartbeatAgeSec > HEARTBEAT_STALE_SEC) return 'wedged';
    return 'indexing';
  }
  if (terminalFail) {
    // Failed most-recent job, but an older successful index may still serve —
    // still flag it, the platform team needs to see failures.
    return 'failed';
  }
  // Committed.
  if (indexedAtMs == null) return 'healthy';
  return nowMs - indexedAtMs > STALE_AGE_MS ? 'stale' : 'healthy';
}

/** Which languages are compiler-verified vs heuristic, from the set of
 *  languages present and the set that produced any SCIP-covered file. */
export function languageCoverage(
  languages: string[],
  scipLanguages: Set<string>
): Array<{ language: string; verified: boolean }> {
  return languages.map((language) => ({ language, verified: scipLanguages.has(language) }));
}

/** `katanox/api` → `api`. Other owners stay visible. */
export function repoLabel(repoId: string): string {
  return repoId.replace(/^katanox\//, '');
}
