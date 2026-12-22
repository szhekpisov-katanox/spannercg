/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Sampled row-level oracle (maintainer requirement, 2026-08-18): beyond
 * count equality, randomly sample N rows from every data-plane table on
 * BOTH sides and verify column-level equality —
 *   graph db:     nodes, edges, files
 *   registry db:  registry_files (fingerprint recomputed locally),
 *                 symbol_defs, symbol_refs (derivation replayed locally,
 *                 including the push's per-file norm-hash dedup)
 * Sampling is seeded and the seed printed, so any failure replays exactly.
 */

import { expect } from 'vitest';
import { parseScipSymbol, symbolHash } from '../../src/registry/symbol-parser';
import { registryFingerprint } from '../../src/registry/registry-push';

/* eslint-disable @typescript-eslint/no-explicit-any */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RowSampleOpts {
  localDbPath: string;
  /** Graph db query (GoogleSQL, named params). */
  gq<T>(sql: string, params?: Record<string, unknown>): Promise<T[]>;
  /** Registry db query. */
  rq<T>(sql: string, params?: Record<string, unknown>): Promise<T[]>;
  repoId: string;
  extractorVersion: string;
  n?: number;
  seed?: number;
}

export async function sampledRowOracle(o: RowSampleOpts): Promise<void> {
  const n = o.n ?? 10;
  const seed = o.seed ?? ((Date.now() ^ process.pid) >>> 0);
  // eslint-disable-next-line no-console
  console.log(`[row-sample-oracle] seed=${seed} n=${n}`);
  const rnd = mulberry32(seed);
  const sample = <T>(rows: T[]): T[] => {
    if (rows.length <= n) return rows;
    const picked = new Set<number>();
    while (picked.size < n) picked.add(Math.floor(rnd() * rows.length));
    return [...picked].sort((a, b) => a - b).map((i) => rows[i]!);
  };

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { DatabaseSync } = require('node:sqlite');
  const local = new DatabaseSync(o.localDbPath, { readOnly: true });
  try {
    // ---- graph: nodes ----
    for (const ln of sample(local.prepare(
      'SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line FROM nodes ORDER BY id'
    ).all()) as any[]) {
      const rows = await o.gq<any>(
        'SELECT kind, name, qualified_name, file_path, language, start_line, end_line FROM nodes WHERE id = @id', { id: ln.id });
      expect(rows.length, `node missing in Spanner: ${ln.id}`).toBe(1);
      for (const c of ['kind', 'name', 'qualified_name', 'file_path', 'language']) {
        expect(String(rows[0][c]), `node ${ln.id} col ${c}`).toBe(String(ln[c]));
      }
      for (const c of ['start_line', 'end_line']) {
        expect(Number(rows[0][c]), `node ${ln.id} col ${c}`).toBe(Number(ln[c]));
      }
    }

    // ---- graph: edges (identity probe; line_key/col_key = value ?? -1) ----
    for (const le of sample(local.prepare(
      'SELECT source, target, kind, line, col, provenance FROM edges ORDER BY source, target, kind, line, col'
    ).all()) as any[]) {
      const rows = await o.gq<any>(
        'SELECT provenance FROM edges WHERE id = @s AND target = @t AND kind = @k AND line_key = @lk AND col_key = @ck',
        { s: le.source, t: le.target, k: le.kind, lk: le.line ?? -1, ck: le.col ?? -1 });
      expect(rows.length, `edge missing in Spanner: ${le.source}->${le.target} ${le.kind}@${le.line}`).toBe(1);
      expect(rows[0].provenance ?? null, `edge provenance ${le.source}->${le.target}`).toBe(le.provenance ?? null);
    }

    // ---- graph + registry: files / registry_files ----
    const allFiles = local.prepare('SELECT path, content_hash, scip_doc_hash, language FROM files ORDER BY path').all() as any[];
    for (const lf of sample(allFiles)) {
      const rows = await o.gq<any>('SELECT content_hash, scip_doc_hash, language FROM files WHERE path = @p', { p: lf.path });
      expect(rows.length, `file missing in Spanner: ${lf.path}`).toBe(1);
      expect(rows[0].content_hash, `file content_hash ${lf.path}`).toBe(lf.content_hash);
      expect(rows[0].scip_doc_hash ?? null, `file scip_doc_hash ${lf.path}`).toBe(lf.scip_doc_hash ?? null);
      expect(rows[0].language, `file language ${lf.path}`).toBe(lf.language);

      const receipts = await o.rq<any>(
        'SELECT fingerprint FROM registry_files WHERE repo_id = @r AND file_path = @p', { r: o.repoId, p: lf.path });
      expect(receipts.length, `receipt missing: ${lf.path}`).toBe(1);
      expect(receipts[0].fingerprint, `receipt fingerprint ${lf.path}`).toBe(
        registryFingerprint(lf.content_hash, o.extractorVersion, lf.scip_doc_hash ?? undefined));
    }

    // ---- registry: symbol_defs / symbol_refs — replay the push derivation
    // (parse → norm → hash, per-file dedup keeping the FIRST row) so each
    // sampled row is compared against its exact expected registry row.
    const defRows = local.prepare('SELECT file_path, symbol_full, node_id, kind FROM scip_defs ORDER BY file_path, symbol_full').all() as any[];
    for (const ld of sample(defRows)) {
      const expected = expectedDefFor(defRows, ld);
      if (!expected) continue; // local symbol (unparseable) — never pushed
      const rows = await o.rq<any>(
        'SELECT symbol_norm, symbol_full, node_id, kind FROM symbol_defs WHERE repo_id = @r AND file_path = @p AND symbol_hash = @h',
        { r: o.repoId, p: ld.file_path, h: expected.hash });
      expect(rows.length, `symbol_def missing: ${ld.file_path} ${ld.symbol_full}`).toBe(1);
      expect(rows[0].symbol_norm).toBe(expected.norm);
      expect(rows[0].symbol_full, `symbol_def full ${ld.file_path}`).toBe(expected.winner.symbol_full);
      expect(rows[0].node_id, `symbol_def node ${ld.file_path} ${ld.symbol_full}`).toBe(expected.winner.node_id);
    }
    const refRows = local.prepare('SELECT file_path, symbol_full, edge_kind, occ_count FROM scip_ext_refs ORDER BY file_path, symbol_full, edge_kind').all() as any[];
    for (const lr of sample(refRows)) {
      const parsed = parseScipSymbol(lr.symbol_full);
      if (!parsed) continue;
      const hash = symbolHash(parsed.symbolNorm);
      const rows = await o.rq<any>(
        'SELECT symbol_norm, occ_count FROM symbol_refs WHERE repo_id = @r AND file_path = @p AND symbol_hash = @h AND edge_kind = @k',
        { r: o.repoId, p: lr.file_path, h: hash, k: lr.edge_kind });
      expect(rows.length, `symbol_ref missing: ${lr.file_path} ${lr.symbol_full} ${lr.edge_kind}`).toBe(1);
      expect(rows[0].symbol_norm).toBe(parsed.symbolNorm);
    }
  } finally {
    local.close();
  }
}

/** The push dedups per (file, norm-hash) keeping the FIRST row in
 *  getScipDefsByFile order (ORDER BY symbol_full) — reproduce that so a
 *  sampled row that LOST its file's dedup is checked against the winner. */
function expectedDefFor(
  allDefs: Array<{ file_path: string; symbol_full: string; node_id: string; kind: string | null }>,
  row: { file_path: string; symbol_full: string }
): { hash: Buffer; norm: string; winner: { symbol_full: string; node_id: string } } | null {
  const parsed = parseScipSymbol(row.symbol_full);
  if (!parsed) return null;
  const norm = parsed.symbolNorm;
  const hash = symbolHash(norm);
  for (const d of allDefs) {
    if (d.file_path !== row.file_path) continue;
    const p = parseScipSymbol(d.symbol_full);
    if (p && p.symbolNorm === norm) return { hash, norm, winner: { symbol_full: d.symbol_full, node_id: d.node_id } };
  }
  return { hash, norm, winner: { symbol_full: row.symbol_full, node_id: (row as { node_id?: string }).node_id ?? '' } };
}
