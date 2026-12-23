/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SCIP overlay adapter — maps a SCIP index (scip-java / scip-kotlinc / any
 * emitter) onto the EXISTING graph as compiler-resolved edges.
 *
 * Partition of responsibility (agreed design):
 *   - tree-sitter remains the sole producer of NODES (ids, spans, FTS) plus
 *     structural edges (`contains`, imports/exports, same-file extraction).
 *   - for a source file COVERED by the SCIP index, this adapter becomes the
 *     sole resolver of cross-file reference edges: its edges are written
 *     before the resolution phase runs, and the file's unresolved refs are
 *     consumed so the name-matcher never guesses there. Files the SCIP index
 *     does not cover keep the full heuristic resolution path.
 *   - one flat edge set at read time: `provenance:'scip'` is bookkeeping for
 *     refresh/audit only — traversal and explore never branch on it.
 *
 * Caller attribution deliberately does NOT depend on SCIP's optional
 * enclosing-range fields: a reference occurrence is attributed to the
 * innermost tree-sitter node whose [startLine, endLine] span contains it.
 * This works for emitters that omit enclosing ranges entirely (scip-clang)
 * and keeps one code path for all languages.
 *
 * Zero dependencies: SCIP protobuf wire decoding is ~100 lines below (the
 * same no-new-deps stance as the hand-rolled TOML serializer).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { OverlayWorkerPool } from './scip-overlay-pool';
import type { QueryBuilder } from '../db/queries';
import type { Edge, EdgeKind, Node } from '../types';

// ---------------------------------------------------------------------------
// Minimal protobuf wire reader (proto3): varints + length-delimited fields.
// Field numbers follow scip.proto (scip-code/scip). Unknown fields skipped.
// ---------------------------------------------------------------------------

class WireReader {
  constructor(private buf: Buffer, public pos = 0, private end = buf.length) {}

  get done(): boolean {
    return this.pos >= this.end;
  }

  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = this.buf[this.pos++]!;
      result += shift < 28 ? (b & 0x7f) << shift : (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return result;
      shift += 7;
    }
  }

  /** Returns [fieldNumber, wireType]. */
  tag(): [number, number] {
    const t = this.varint();
    return [t >>> 3, t & 7];
  }

  bytes(): Buffer {
    const len = this.varint();
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  sub(): WireReader {
    const len = this.varint();
    const r = new WireReader(this.buf, this.pos, this.pos + len);
    this.pos += len;
    return r;
  }

  skip(wireType: number): void {
    if (wireType === 0) this.varint();
    else if (wireType === 1) this.pos += 8;
    else if (wireType === 2) {
      // NOT `this.pos += this.varint()`: JS evaluates the lvalue's current
      // value BEFORE the call, discarding varint()'s own advance — every
      // unknown length-delimited field then lands short and desyncs.
      const len = this.varint();
      this.pos += len;
    } else if (wireType === 5) this.pos += 4;
    else throw new Error(`scip-adapter: unsupported wire type ${wireType}`);
  }

  packedVarints(): number[] {
    const sub = this.sub();
    const out: number[] = [];
    while (!sub.done) out.push(sub.varint());
    return out;
  }
}

interface ScipOccurrence {
  /** 0-based start line of the occurrence. */
  line: number;
  symbol: string;
  /** SymbolRole bitset; bit 1 = Definition. */
  roles: number;
}

interface ScipRelationship {
  symbol: string;
  isImplementation: boolean;
}

interface ScipSymbolInfo {
  symbol: string;
  relationships: ScipRelationship[];
}

export interface ScipDocument {
  relativePath: string;
  occurrences: ScipOccurrence[];
  symbols: ScipSymbolInfo[];
  /** sha256 of the document's serialized bytes — the per-file derivation
   * fingerprint component (task #25): a regenerated artifact changes exactly
   * the covered files' hashes, so the push comparison self-detects overlay
   * refreshes with no file-content change. */
  docHash: string;
}

function readLineRange(r: WireReader): number {
  // SingleLineRange{line=1,...} / MultiLineRange{start_line=1,...} — field 1
  // is the (0-based) start line in both shapes.
  let line = 0;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === 0) line = r.varint();
    else r.skip(w);
  }
  return line;
}

function readOccurrence(r: WireReader): ScipOccurrence {
  let line = -1;
  let symbol = '';
  let roles = 0;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) {
      // Deprecated packed range [startLine, startChar, (endLine,) endChar].
      const range = w === 2 ? r.packedVarints() : [r.varint()];
      if (line < 0 && range.length > 0) line = range[0]!;
    } else if (f === 8 || f === 9) {
      // single_line_range / multi_line_range (current encoding).
      line = readLineRange(r.sub());
    } else if (f === 2) symbol = r.bytes().toString('utf8');
    else if (f === 3 && w === 0) roles = r.varint();
    else r.skip(w);
  }
  return { line, symbol, roles };
}

function readRelationship(r: WireReader): ScipRelationship {
  let symbol = '';
  let isImplementation = false;
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) symbol = r.bytes().toString('utf8');
    else if (f === 3 && w === 0) isImplementation = r.varint() !== 0;
    else r.skip(w);
  }
  return { symbol, isImplementation };
}

function readSymbolInfo(r: WireReader): ScipSymbolInfo {
  let symbol = '';
  const relationships: ScipRelationship[] = [];
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) symbol = r.bytes().toString('utf8');
    else if (f === 4) relationships.push(readRelationship(r.sub()));
    else r.skip(w);
  }
  return { symbol, relationships };
}

function readDocument(r: WireReader, docHash: string): ScipDocument {
  let relativePath = '';
  const occurrences: ScipOccurrence[] = [];
  const symbols: ScipSymbolInfo[] = [];
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) relativePath = r.bytes().toString('utf8');
    else if (f === 2) occurrences.push(readOccurrence(r.sub()));
    else if (f === 3) symbols.push(readSymbolInfo(r.sub()));
    else r.skip(w);
  }
  return { relativePath, occurrences, symbols, docHash };
}

/** Read ONLY a document's relative_path (field 1), skipping all other fields —
 *  the cheap peek that lets readIndex drop uncovered documents (e.g. an
 *  artifact's android/ docs on intellij-community) without paying their
 *  sha256 + full occurrence decode. */
function peekRelativePath(slice: Buffer): string {
  const r = new WireReader(slice);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1) return r.bytes().toString('utf8');
    r.skip(w);
  }
  return '';
}

function readIndex(buf: Buffer, keep?: (relPath: string) => boolean): ScipDocument[] {
  const r = new WireReader(buf);
  const docs: ScipDocument[] = [];
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 2) {
      const slice = r.bytes();
      // Prefilter BEFORE hashing/decoding. Safe by construction: the keep
      // predicate mirrors the overlay's own file lookup (exact + suffix), and
      // a document whose lookup misses can only ever produce unmatched
      // targets — byte-identical to the document being absent.
      if (keep && !keep(peekRelativePath(slice))) continue;
      // Hash the document's raw bytes before parsing them — the per-file
      // derivation fingerprint (see ScipDocument.docHash).
      docs.push(readDocument(new WireReader(slice), createHash('sha256').update(slice).digest('hex')));
    }
    else r.skip(w);
  }
  return docs;
}

/** One document's byte position inside a .scip file — the parallel overlay's
 *  work-distribution unit: the main thread walks boundaries (cheap varint
 *  skipping + relativePath peek, no decode), workers re-read and decode
 *  their own slices. Mirrors readIndex's top-level walk exactly. */
export interface ScipDocBoundary {
  file: string;
  offset: number;
  length: number;
  relPath: string;
}

export function indexScipBoundaries(file: string, buf: Buffer): ScipDocBoundary[] {
  const r = new WireReader(buf);
  const out: ScipDocBoundary[] = [];
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 2) {
      const slice = r.bytes();
      out.push({ file, offset: r.pos - slice.length, length: slice.length, relPath: peekRelativePath(slice) });
    } else r.skip(w);
  }
  return out;
}

/** Decode one document slice — same hash-then-parse as readIndex. */
export function decodeScipDocSlice(slice: Buffer): ScipDocument {
  return readDocument(new WireReader(slice), createHash('sha256').update(slice).digest('hex'));
}

/**
 * Load every document from one or more SCIP inputs — each a single .scip file
 * or a directory (e.g. a compiler plugin's targetroot) searched recursively
 * for *.scip files. A mixed-language repo typically has one artifact per
 * compiler toolchain (javac, kotlinc, scip-typescript, …); inputs are
 * language-agnostic because documents self-describe their file.
 *
 * When the same relative_path appears in more than one input, the LATER
 * input's document wins — deterministic, and lets a fresh partial artifact
 * override a stale aggregate. Output is sorted by relative_path: the
 * overlay's edge output must be byte-stable across runs (#1015 discipline).
 */
/** Enumerate the .scip files behind one or more inputs (file or targetroot dir). */
export function collectScipFiles(scipPath: string | string[]): string[] {
  const inputs = Array.isArray(scipPath) ? scipPath : [scipPath];
  const files: string[] = [];
  for (const input of inputs) {
    const stat = fs.statSync(input);
    if (stat.isDirectory()) {
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const p = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(p);
          else if (entry.name.endsWith('.scip')) files.push(p);
        }
      };
      walk(input);
    } else {
      files.push(input);
    }
  }
  return files;
}

/**
 * Validate user-supplied `--scip` input(s) up front and return the resolved
 * `.scip` files. Rejects missing paths, directories containing zero `.scip`
 * files (e.g. a failed build targetroot), and unreadable files so an empty
 * or broken `--scip` argument can never silently run a 0-doc overlay and
 * vouch for SCIP coverage.
 */
export function validateScipInputs(scipPath: string | string[]): string[] {
  const inputs = Array.isArray(scipPath) ? scipPath : [scipPath];
  if (inputs.length === 0) {
    throw new Error('--scip: at least one .scip file or directory is required');
  }
  const resolved: string[] = [];
  for (const input of inputs) {
    if (!fs.existsSync(input)) {
      throw new Error(`--scip: no such file or directory: ${input}`);
    }
    let files: string[];
    try {
      files = collectScipFiles(input);
    } catch (err) {
      throw new Error(`--scip: cannot read ${input}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (files.length === 0) {
      throw new Error(`--scip: no .scip files found in ${input}`);
    }
    let bytes = 0;
    for (const f of files) {
      try {
        fs.accessSync(f, fs.constants.R_OK);
        bytes += fs.statSync(f).size;
      } catch (err) {
        throw new Error(`--scip: cannot read ${f}: ${err instanceof Error ? err.message : String(err)}`);
      }
      resolved.push(f);
    }
    if (bytes === 0) {
      // A truncated/never-written artifact (build died after creating the
      // file) decodes to zero documents — same failure class as an empty dir.
      throw new Error(`--scip: no SCIP data in ${input} (every .scip file is empty)`);
    }
  }
  return resolved;
}

/**
 * Content hash of an entire SCIP corpus (every input file's bytes, in the
 * same deterministic order the loader uses). Stored in graph metadata so a
 * sync can tell an artifact-only refresh (regenerated corpus, zero source
 * files changed) from a no-op — without this, `sync --scip` skipped the
 * overlay whenever no files changed and a refreshed artifact was silently
 * ignored (task #25).
 */
export function hashScipInputs(scipPath: string | string[]): string {
  const h = createHash('sha256');
  for (const f of collectScipFiles(scipPath)) {
    h.update(f).update('\0').update(fs.readFileSync(f)).update('\0');
  }
  return h.digest('hex');
}

export function loadScipDocuments(
  scipPath: string | string[],
  keep?: (relPath: string) => boolean
): ScipDocument[] {
  const files = collectScipFiles(scipPath);
  const byPath = new Map<string, ScipDocument>();
  for (const f of files) {
    for (const doc of readIndex(fs.readFileSync(f), keep)) byPath.set(doc.relativePath, doc);
  }
  const docs = [...byPath.values()];
  docs.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  return docs;
}

// ---------------------------------------------------------------------------
// SCIP symbol descriptors → names
// ---------------------------------------------------------------------------

/**
 * Last descriptor of a SCIP symbol → its bare name and shape.
 * `okhttp3/Route#equals().` → { name: 'equals', shape: 'method' }
 * `okhttp3/Route#`          → { name: 'Route',  shape: 'type' }
 * `okhttp3/internal/x.`     → { name: 'x',      shape: 'term' }
 * Package descriptors (`okhttp3/`) and `local N` symbols return null.
 */
export function parseSymbolName(symbol: string): { name: string; shape: 'method' | 'type' | 'term' } | null {
  if (symbol.startsWith('local ')) return null;
  // The name is extracted by scanning BACKWARD from the shape suffix.
  // Splitting on spaces is unsafe: backtick-escaped names may contain them
  // (`weird name`), and the scheme/package prefix tokens are irrelevant here.
  let shape: 'method' | 'type' | 'term';
  let nameEnd: number;
  if (symbol.endsWith(').')) {
    shape = 'method';
    nameEnd = symbol.lastIndexOf('(');
    if (nameEnd <= 0) return null;
  } else if (symbol.endsWith('#')) {
    shape = 'type';
    nameEnd = symbol.length - 1;
  } else if (symbol.endsWith('.')) {
    shape = 'term';
    nameEnd = symbol.length - 1;
  } else {
    return null; // package (`/`), parameter, type-parameter, meta …
  }
  let name: string;
  if (symbol[nameEnd - 1] === '`') {
    const open = symbol.lastIndexOf('`', nameEnd - 2);
    if (open < 0) return null;
    name = symbol.slice(open + 1, nameEnd - 1);
  } else {
    let start = nameEnd;
    while (start > 0 && !'/#.`] '.includes(symbol[start - 1]!)) start--;
    name = symbol.slice(start, nameEnd);
  }
  if (!name) return null;
  return { name, shape };
}

/** `okhttp3/Route#<init>().` → the owning type's symbol `okhttp3/Route#`. */
function ownerTypeSymbol(symbol: string): string | null {
  const hash = symbol.lastIndexOf('#');
  return hash > 0 ? symbol.slice(0, hash + 1) : null;
}

// ---------------------------------------------------------------------------
// Overlay application
// ---------------------------------------------------------------------------

const CONTAINER_KINDS = new Set(['function', 'method', 'property', 'constant', 'variable', 'class', 'struct', 'interface', 'trait', 'protocol', 'enum', 'component']);
const CALLABLE_KINDS = new Set(['function', 'method']);
const INTERFACE_KINDS = new Set(['interface', 'trait', 'protocol']);

export interface ScipOverlayStats {
  documents: number;
  coveredFiles: number;
  edges: number;
  byKind: Record<string, number>;
  refsConsumed: number;
  unmatchedTargets: number;
}

// ---------------------------------------------------------------------------
// Shared binding core — ONE implementation used by BOTH the sequential path
// and the parallel workers (scip-overlay-worker.ts). The two modes differ
// only in scheduling; divergence is pinned to zero by the forced-parallel
// oracle test (sequential output must be byte-identical to parallel).
// ---------------------------------------------------------------------------

export interface ScipEdgeEvent {
  source: string;
  target: string;
  kind: EdgeKind;
  line: number | undefined;
  refName: string;
}
export interface ScipExtRefEvent {
  filePath: string;
  symbolFull: string;
  nodeId: string;
  edgeKind: string;
  line: number | null;
}
export interface ScipDocBindResult {
  relPath: string;
  /** Project path when covered, null when the doc has no indexed file. */
  coveredFile: string | null;
  docHash: string;
  edgeEvents: ScipEdgeEvent[];
  extRefEvents: ScipExtRefEvent[];
  unmatched: number;
}
export interface ScipBindCtx {
  fileNodes(relPath: string): Node[] | null;
  nodeAtDef(symbol: string): Node | null;
  defsHas(symbol: string): boolean;
  /** SPANNERCG_SCIP_DEBUG support only. */
  defsGet?(symbol: string): { relPath: string; line: number } | null;
  dbg?: string;
}

/** Per-file node lookup with cache: exact project path, then unique-suffix
 *  fallback — the coverage rule. Factory so the sequential path (QueryBuilder)
 *  and workers (their own read-only connection) share ONE implementation. */
export function createFileNodes(
  getNodesByFile: (p: string) => Node[],
  findFileBySuffix: (p: string) => string | null | undefined
): (relPath: string) => Node[] | null {
  const nodesByFile = new Map<string, Node[] | null>();
  return (relPath: string): Node[] | null => {
    let cached = nodesByFile.get(relPath);
    if (cached !== undefined) return cached;
    let nodes = getNodesByFile(relPath);
    if (nodes.length === 0) {
      const alt = findFileBySuffix(relPath);
      nodes = alt ? getNodesByFile(alt) : [];
    }
    cached = nodes.length > 0 ? nodes : null;
    nodesByFile.set(relPath, cached);
    return cached;
  };
}

/** Innermost container whose span holds `line` (1-based). Containers are
 *  filtered once per node list and results memoized per line — pure caching,
 *  byte-identical selection to the original linear scan. */
const enclosingCache = new WeakMap<Node[], { containers: Node[]; byLine: Map<number, Node | null> }>();
export function enclosingContainer(nodes: Node[], line: number): Node | null {
  let c = enclosingCache.get(nodes);
  if (!c) {
    c = { containers: nodes.filter((n) => CONTAINER_KINDS.has(n.kind)), byLine: new Map() };
    enclosingCache.set(nodes, c);
  }
  const memo = c.byLine.get(line);
  if (memo !== undefined) return memo;
  let best: Node | null = null;
  for (const n of c.containers) {
    if (n.startLine > line || n.endLine < line) continue;
    if (!best || n.endLine - n.startLine < best.endLine - best.startLine) best = n;
  }
  c.byLine.set(line, best);
  return best;
}

/** Node defined at a SCIP def site (name match, nearest startLine, ±2
 *  tolerance), memoized per symbol. The def-site lookup is injected: a Map
 *  on the sequential path, the shared phonebook in workers. */
export function createNodeAtDef(
  defLookup: (symbol: string) => { relPath: string; line: number } | null,
  fileNodes: (relPath: string) => Node[] | null
): (symbol: string) => Node | null {
  const memo = new Map<string, Node | null>();
  return (symbol: string): Node | null => {
    const hit = memo.get(symbol);
    if (hit !== undefined) return hit;
    const compute = (): Node | null => {
      const def = defLookup(symbol);
      if (!def) return null;
      const parsed = parseSymbolName(symbol);
      if (!parsed) return null;
      const nodes = fileNodes(def.relPath);
      if (!nodes) return null;
      const defLine = def.line + 1; // SCIP is 0-based
      let best: Node | null = null;
      let bestDist = Infinity;
      for (const n of nodes) {
        // Synthetic `file:<relPath>` container nodes are never SCIP symbol
        // definitions (and exceed `symbol_defs.node_id STRING(64)` on deep paths).
        if (n.kind === 'file') continue;
        if (n.name !== parsed.name) continue;
        const dist = Math.abs(n.startLine - defLine);
        if (dist > 2) continue;
        if (dist < bestDist) {
          best = n;
          bestDist = dist;
        }
      }
      return best;
    };
    const result = compute();
    memo.set(symbol, result);
    return result;
  };
}

/** Bind ONE document: the occurrence loop (calls/references/instantiates)
 *  and the relationship loop (implements/extends/overrides), emitting raw
 *  events. Dedup, self-edge filtering, aggregation, and stats accounting
 *  happen at the MERGE (in document order), identically for both modes. */
export function bindScipDoc(doc: ScipDocument, ctx: ScipBindCtx): ScipDocBindResult {
  const out: ScipDocBindResult = {
    relPath: doc.relativePath,
    coveredFile: null,
    docHash: doc.docHash,
    edgeEvents: [],
    extRefEvents: [],
    unmatched: 0,
  };
  const nodes = ctx.fileNodes(doc.relativePath);
  if (!nodes) return out; // outside our index (generated sources, excluded)
  out.coveredFile = nodes[0]!.filePath;
  const { nodeAtDef, dbg } = ctx;
  const addEdge = (source: string, target: string, kind: EdgeKind, line: number | undefined, refName: string) =>
    out.edgeEvents.push({ source, target, kind, line, refName });
  const addExtRef = (filePath: string, symbolFull: string, nodeId: string, edgeKind: string, line: number | null) => {
    if (ctx.defsHas(symbolFull)) return; // defined in-corpus: unbound ≠ external
    out.extRefEvents.push({ filePath, symbolFull, nodeId, edgeKind, line });
  };

  for (const occ of doc.occurrences) {
    if ((occ.roles & 1) !== 0 || occ.line < 0) continue; // definitions handled below
    if (occ.symbol.startsWith('local ')) continue;
    const line = occ.line + 1;
    const caller = enclosingContainer(nodes, line);
    if (!caller) continue;

    const parsed = parseSymbolName(occ.symbol);
    if (!parsed) continue;

    // Constructor reference → `instantiates` the owning type.
    if (parsed.shape === 'method' && parsed.name === '<init>') {
      const owner = ownerTypeSymbol(occ.symbol);
      const target = owner ? nodeAtDef(owner) : null;
      if (target) addEdge(caller.id, target.id, 'instantiates', line, target.name);
      else {
        out.unmatched++;
        addExtRef(caller.filePath, owner ?? occ.symbol, caller.id, 'instantiates', line);
      }
      continue;
    }

    const target = nodeAtDef(occ.symbol);
    if (!target) {
      if (dbg && occ.symbol.includes(dbg)) {
        const def = ctx.defsGet?.(occ.symbol);
        console.error(`[scip-debug] UNBOUND ref ${occ.symbol} @${doc.relativePath}:${occ.line + 1} — def=${def ? `${def.relPath}:${def.line + 1}` : 'NONE'} parsed=${JSON.stringify(parseSymbolName(occ.symbol))}`);
      }
      out.unmatched++; // external (stdlib/deps) or unindexed
      addExtRef(caller.filePath, occ.symbol, caller.id, parsed.shape === 'method' ? 'calls' : 'references', line);
      continue;
    }
    if (dbg && occ.symbol.includes(dbg)) {
      console.error(`[scip-debug] bound ref ${occ.symbol} @${doc.relativePath}:${occ.line + 1} -> ${target.name}@${target.filePath}:${target.startLine} caller=${caller.name}`);
    }
    const kind: EdgeKind = CALLABLE_KINDS.has(target.kind) ? 'calls' : 'references';
    addEdge(caller.id, target.id, kind, line, target.name);
  }

  // implements/extends/overrides from SCIP relationships.
  for (const sym of doc.symbols) {
    if (sym.relationships.length === 0) continue;
    const source = nodeAtDef(sym.symbol);
    if (!source) continue;
    const srcParsed = parseSymbolName(sym.symbol);
    for (const rel of sym.relationships) {
      if (!rel.isImplementation) continue;
      const target = nodeAtDef(rel.symbol);
      if (!target) {
        // External supertype (kotlin/Any#, java/lang/…) — the task #24
        // family. Method-to-method is an override of an external method;
        // for type-to-type the interface-ness of the unseen target is
        // unknowable, so 'extends' stands in as the generic supertype kind.
        const relParsedExt = parseSymbolName(rel.symbol);
        const extKind = srcParsed?.shape === 'method' && relParsedExt?.shape === 'method' ? 'overrides' : 'extends';
        addExtRef(source.filePath, rel.symbol, source.id, extKind, source.startLine);
        continue;
      }
      const relParsed = parseSymbolName(rel.symbol);
      let kind: EdgeKind;
      if (srcParsed?.shape === 'method' && relParsed?.shape === 'method') kind = 'overrides';
      else if (INTERFACE_KINDS.has(target.kind)) kind = 'implements';
      else kind = 'extends';
      addEdge(source.id, target.id, kind, source.startLine, target.name);
    }
  }
  return out;
}

/**
 * Apply a SCIP index as an edge overlay. MUST run after extraction and
 * BEFORE the resolution phase: covered files' unresolved refs are consumed
 * here, which is exactly what makes SCIP their sole cross-file resolver.
 */
export async function applyScipOverlay(queries: QueryBuilder, scipPath: string | string[], _projectRoot?: string, onDoc?: (current: number, total: number) => void): Promise<ScipOverlayStats> {
  // Per-file node cache — shared factory (createFileNodes): the SAME lookup
  // (and cache) backs the load-time keep predicate and the apply below.
  // In-memory suffix index for coverage MISSES: the SQL fallback
  // (path LIKE '%/' || ?) FULL-SCANS the files table once per uncovered
  // document — measured 533s at 193K files with ~4.5K uncovered docs, and
  // the entirety of the "flat ~272s decode window" at 84K files. Built in
  // one pass (~20MB at mega scale). Underscores are matched LITERALLY here:
  // the first version diverted any `_`-bearing path to SQL to preserve
  // LIKE's `_`-as-wildcard semantics, but real relative paths carry literal
  // underscores by the thousand (IntelliJ: 4,696 of 13,934 misses, e.g.
  // generated `_AgslLexer.java` — × 40ms/LIKE-scan = the entire remaining
  // 192s coverage segment). LIKE's wildcard reading was itself wrong for
  // paths: it could bind a doc to a near-miss file or manufacture false
  // ambiguity. Only `%` (never a real path character) still falls back.
  const suffixIndex = (() => {
    let byBase: Map<string, string[]> | null = null;
    return (relPath: string): string | null | undefined => {
      const norm = relPath.replace(/\\/g, '/');
      if (norm.includes('%')) return queries.findFileBySuffix?.(norm);
      if (!byBase) {
        byBase = new Map();
        const rows = (queries as unknown as { db: { prepare(sql: string): { all(): unknown[] } } }).db
          .prepare('SELECT path FROM files').all() as Array<{ path: string }>;
        for (const r of rows) {
          const base = r.path.slice(r.path.lastIndexOf('/') + 1).toLowerCase();
          let list = byBase.get(base);
          if (!list) byBase.set(base, (list = []));
          list.push(r.path);
        }
      }
      const base = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase();
      const bucket = byBase.get(base);
      if (!bucket) return null;
      const lower = norm.toLowerCase();
      const matches = bucket.filter((p) => {
        const pl = p.toLowerCase();
        return pl === lower || pl.endsWith('/' + lower);
      });
      if (matches.length === 1) return matches[0];
      // >=2 matches: SQL LIKE is ASCII-case-insensitive too, so its match
      // count is also >=2 and its unique-rule answers null — no SQL round
      // trip needed. (The prior "defer ambiguity to SQL" branch full-scanned
      // per common-basename miss: 184s of tier-5's overlay at IJ, where
      // uncovered test fixtures share names like Main.java by the hundred.)
      return null;
    };
  })();
  const fileNodes = createFileNodes(
    (p) => queries.getNodesByFile(p),
    suffixIndex
  );
  const dbg = process.env.SPANNERCG_SCIP_DEBUG;

  // Mode decision. Parallel engages only at mega-corpus scale (default
  // ≥10,000 covered documents ≈ 20% of IntelliJ, maintainer-set threshold —
  // Spring/django-class repos keep the sequential path and zero thread
  // overhead). SPANNERCG_OVERLAY_WORKERS=0 forces sequential;
  // SPANNERCG_OVERLAY_MIN_DOCS overrides the threshold (tests set =1).
  const minDocs = Math.max(1, Number(process.env.SPANNERCG_OVERLAY_MIN_DOCS ?? 10000) || 10000);
  const workersEnv = process.env.SPANNERCG_OVERLAY_WORKERS;
  const workerCount = workersEnv !== undefined && workersEnv !== ''
    ? Math.max(0, Math.floor(Number(workersEnv)) || 0)
    : Math.min(Math.max(1, os.cpus().length - 2), 16);
  // Workers open their own read-only connections — resolve the db's real
  // file path from SQLite itself (projectRoot can't be trusted: ephemeral
  // scratch mode keeps the db elsewhere). In-memory dbs force sequential.
  let dbFile = '';
  try {
    const row = (queries as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db
      .prepare('PRAGMA database_list').get() as { file?: string } | undefined;
    dbFile = row?.file ?? '';
  } catch { /* sequential fallback */ }

  // Sub-stage logging throughout: the overlay is minutes-long at mega-corpus
  // scale and used to emit NOTHING between its start and its summary line —
  // piped/CI logs read as hung. Never under MCP: the overlay only runs when
  // scipIndexPath is passed, which the MCP/watch paths never do.
  // Compiled worker required (same rule as the parse pool): running from
  // source falls back to sequential unless a test points at a built worker.
  const workerPath = process.env.SPANNERCG_OVERLAY_WORKER_PATH ?? path.join(__dirname, 'scip-overlay-worker.js');
  const workerAvailable = fs.existsSync(workerPath);

  const tLoad = Date.now();
  const seg: Array<[string, number]> = [];
  let parallelBoundaries: ScipDocBoundary[] | null = null;
  if (workerCount >= 2 && dbFile && workerAvailable) {
    // Boundary walk (varint skipping + path peek, no decode) — cheap enough
    // to run whenever workers are possible. Doc identity mirrors
    // loadScipDocuments exactly: LAST file's doc wins per relativePath,
    // then docs ordered by relativePath.
    const tSeg = Date.now();
    const all: ScipDocBoundary[] = [];
    for (const f of collectScipFiles(scipPath)) all.push(...indexScipBoundaries(f, fs.readFileSync(f)));
    seg.push(['read+walk', Date.now() - tSeg]);
    const byPath = new Map<string, ScipDocBoundary>();
    for (const b of all) byPath.set(b.relPath, b);
    // Existence-only coverage probe. v1 used fileNodes() here, which
    // materialized EVERY covered file's node rows on the main thread
    // (~2.28M rows at IntelliJ) before any worker started — the serial
    // stall the 5-file benchmark exposed: 14 workers idle, overlay wall
    // unchanged. Same coverage rule (exact path, else unique suffix),
    // zero row materialization; in parallel mode the main thread never
    // needs node rows at all (workers pre-bind the defs it persists).
    const rawLocal = (queries as unknown as { db: { prepare(sql: string): { get(...a: unknown[]): unknown } } }).db;
    const nodeExists = rawLocal.prepare('SELECT 1 FROM nodes WHERE file_path = ? LIMIT 1');
    const coveredProbe = (relPath: string): boolean => {
      if (nodeExists.get(relPath) !== undefined) return true;
      const alt = suffixIndex(relPath);
      return alt ? nodeExists.get(alt) !== undefined : false;
    };
    const tCover = Date.now();
    const kept = [...byPath.values()].filter((b) => coveredProbe(b.relPath));
    kept.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    seg.push(['coverage', Date.now() - tCover]);
    if (kept.length >= minDocs) parallelBoundaries = kept;
  }


  // Persistent per-10% progress lines, independent of terminal mode: the
  // TTY path renders onProgress as SELF-ERASING animation frames, which
  // vanish from captured logs (agent harnesses allocate PTYs — observed on
  // the 10-node E2E: local pipes showed progress, VM logs never did).
  // console.log survives every capture mode. Quiet under 2048 docs.
  let lastLogStep = -1;
  const onDocLogged = (current: number, total: number) => {
    onDoc?.(current, total);
    if (total >= 2048 && current > 0) {
      const step = Math.floor((current / total) * 10);
      if (step > lastLogStep) {
        lastLogStep = step;
        console.log(`SCIP overlay: ${current}/${total} documents`);
      }
    }
  };

  let docs: ScipDocument[] | null = null;
  let pool: OverlayWorkerPool | null = null;
  let defs: Map<string, { relPath: string; line: number }>;
  if (parallelBoundaries) {
    console.log(`SCIP overlay: ${parallelBoundaries.length} covered documents — parallel mode, ${workerCount} workers`);
    pool = new OverlayWorkerPool(workerCount, dbFile, workerPath, dbg);
    const tSpawn = Date.now();
    await pool.start();
    seg.push(['spawn', Date.now() - tSpawn]);
    const tDecode = Date.now();
    try {
      defs = await pool.decodePhase(parallelBoundaries, onDocLogged);
    } catch (err) {
      await pool.shutdown().catch(() => undefined);
      throw err;
    }
    seg.push(['worker-decode', (pool.lastDecodeReplyAt || Date.now()) - tDecode]);
    seg.push(['defs-merge', Date.now() - (pool.lastDecodeReplyAt || Date.now())]);
    console.log(`SCIP overlay: decoded ${parallelBoundaries.length} covered documents in ${Date.now() - tLoad}ms`);
    console.log(`SCIP overlay: decode segments — ${seg.map(([n, t]) => `${n} ${t}ms`).join(', ')}`);
  } else {
    docs = loadScipDocuments(scipPath, (rel) => fileNodes(rel) !== null);
    console.log(`SCIP overlay: decoded ${docs.length} covered documents in ${Date.now() - tLoad}ms`);
    // Definition sites: symbol → first (deterministic: docs sorted) def site.
    defs = new Map();
    for (const doc of docs) {
      for (const occ of doc.occurrences) {
        if ((occ.roles & 1) !== 0 && occ.line >= 0 && !defs.has(occ.symbol)) {
          defs.set(occ.symbol, { relPath: doc.relativePath, line: occ.line });
        }
      }
    }
  }
  const docCount = parallelBoundaries ? parallelBoundaries.length : docs!.length;
  const stats: ScipOverlayStats = { documents: docCount, coveredFiles: 0, edges: 0, byKind: {}, refsConsumed: 0, unmatchedTargets: 0 };


  // Shared-core binding helpers (see createNodeAtDef / enclosingContainer /
  // bindScipDoc above — the parallel workers build the SAME closures over
  // the shared phonebook + their own read-only connections).
  const nodeAtDef = createNodeAtDef((s) => defs.get(s) ?? null, fileNodes);

  const edges: Edge[] = [];
  const seen = new Set<string>();

  // Overlay persistence (registry phase 1, task #24): collect what this
  // function already knows and previously DISCARDED — references whose
  // target is outside this corpus (stats.unmatchedTargets was their only
  // trace). Aggregated per (file, symbol, kind); "external" means the corpus
  // has NO Definition occurrence for the symbol (an internal-but-unbound
  // symbol is an extraction gap, not an external dependency).
  const extRefAgg = new Map<string, { filePath: string; symbolFull: string; nodeId: string; edgeKind: string; firstLine: number | null; occCount: number }>();
  // NOTE: the "defined in-corpus ⇒ not external" gate now lives in
  // bindScipDoc (ctx.defsHas) so both scheduling modes share it; events
  // arriving here are pre-gated.
  const addExtRef = (filePath: string, symbolFull: string, nodeId: string, edgeKind: string, line: number | null) => {
    const key = `${filePath}\n${symbolFull}\n${edgeKind}`;
    const cur = extRefAgg.get(key);
    if (cur) {
      cur.occCount++;
      if (line !== null && (cur.firstLine === null || line < cur.firstLine)) cur.firstLine = line;
    } else {
      extRefAgg.set(key, { filePath, symbolFull, nodeId, edgeKind, firstLine: line, occCount: 1 });
    }
  };
  const addEdge = (source: string, target: string, kind: EdgeKind, line: number | undefined, refName: string) => {
    const key = `${source}|${target}|${kind}|${line ?? -1}`;
    if (seen.has(key) || source === target) return;
    seen.add(key);
    edges.push({
      source,
      target,
      kind,
      line,
      metadata: { resolvedBy: 'scip-overlay', refName, confidence: 1.0 },
      provenance: 'scip',
    } as Edge);
    stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1;
  };

  const coveredFiles: string[] = [];
  const docHashByFile = new Map<string, string>();
  const mergeDoc = (r: ScipDocBindResult) => {
    if (!r.coveredFile) return; // outside our index (generated sources, excluded)
    coveredFiles.push(r.coveredFile);
    docHashByFile.set(r.coveredFile, r.docHash);
    stats.coveredFiles++;
    stats.unmatchedTargets += r.unmatched;
    for (const e of r.edgeEvents) addEdge(e.source, e.target, e.kind, e.line, e.refName);
    for (const x of r.extRefEvents) addExtRef(x.filePath, x.symbolFull, x.nodeId, x.edgeKind, x.line);
  };

  if (pool) {
    // Parallel: workers bind their held documents against the shared
    // phonebook; the pool merges results back in DOCUMENT order.
    try {
      await pool.bindPhase(defs, parallelBoundaries!, mergeDoc, onDocLogged);
    } finally {
      await pool.shutdown().catch(() => undefined);
    }
  } else {
    const ctx: ScipBindCtx = { fileNodes, nodeAtDef, defsHas: (s) => defs.has(s), defsGet: (s) => defs.get(s) ?? null, dbg };
    let docIndex = 0;
    for (const doc of docs!) {
      // Every 64 docs keeps the callback overhead invisible while the label
      // still visibly advances at mega-corpus scale (48K docs at IntelliJ).
      if (docIndex % 64 === 0 || docIndex === docs!.length - 1) onDocLogged(docIndex + 1, docs!.length);
      docIndex++;
      mergeDoc(bindScipDoc(doc, ctx));
    }
  }

  const consumeTargets = [...new Set(coveredFiles)];

  // Restore the partition invariant before inserting SCIP edges: if a covered
  // file was previously synced without SCIP (plain sync, file watcher, or
  // newly covered unchanged file), its pre-overlay `scip_doc_hash` is empty
  // and it may carry stale resolver edges alongside our fresh SCIP edges
  // (which `INSERT OR IGNORE` won't replace). Purge those in one batch for
  // only the uncovered subset — deletes nothing on a fresh `index --scip` (no
  // resolver edges exist yet) or healthy `sync --scip`, and never touches
  // partially hydrated stamped files in `sync --ephemeral`.
  const purgeTargets = queries.getUncoveredFiles(consumeTargets);
  if (purgeTargets.length > 0) {
    const rawDbPurge = (queries as unknown as { db: { transaction(fn: () => void): () => void } }).db;
    rawDbPurge.transaction(() => {
      queries.deleteResolverEdgesFromFiles(purgeTargets);
    })();
  }

  // Canonical order before insert: run-to-run byte stability of the graph.
  edges.sort((a, b) =>
    a.kind < b.kind ? -1 : a.kind > b.kind ? 1 :
    a.source < b.source ? -1 : a.source > b.source ? 1 :
    a.target < b.target ? -1 : a.target > b.target ? 1 :
    (a.line ?? -1) - (b.line ?? -1)
  );
  queries.insertEdges(edges);
  stats.edges = edges.length;

  // Consume covered files' unresolved refs — this is the partition: the
  // name-matcher never runs where the compiler already answered. Each covered
  // file also records its document's hash — the derivation component of the
  // push fingerprint (task #25): a regenerated artifact changes these hashes,
  // so the push comparison detects overlay refreshes without any file-content
  // change (the case that used to need a manual full push).
  // One transaction for the whole consume+stamp sweep — the per-file
  // autocommit version paid one implicit commit per covered file, a real
  // cost at mega-corpus scale (48K covered files at IntelliJ). Progress
  // prints every ~10% on large corpora: this loop is where a missing
  // unresolved_refs index once ground for hours with zero output.
  const tConsume = Date.now();
  const consumeStep = Math.max(1, Math.floor(consumeTargets.length / 10));
  const rawDbConsume = (queries as unknown as { db: { transaction(fn: () => void): () => void } }).db;
  rawDbConsume.transaction(() => {
    for (let i = 0; i < consumeTargets.length; i++) {
      if (consumeTargets.length >= 2048 && i > 0 && i % consumeStep === 0) {
        console.log(`SCIP overlay: consuming refs — ${i}/${consumeTargets.length} files`);
      }
      const filePath = consumeTargets[i]!;
      stats.refsConsumed += queries.deleteUnresolvedByFile(filePath);
      const h = docHashByFile.get(filePath);
      if (h) {
        try { queries.setFileScipDocHash(filePath, h); } catch { /* pre-migration schema */ }
      }
    }
  })();
  if (consumeTargets.length >= 2048) {
    console.log(`SCIP overlay: consumed refs for ${consumeTargets.length} files in ${Date.now() - tConsume}ms`);
  }

  // Persist the overlay's knowledge (registry phase 1, task #24): the defs
  // this corpus binds and the references whose targets live OUTSIDE it —
  // per-file replace for every covered file (which also clears stale rows
  // when a file's coverage shrinks), one transaction for the whole batch.
  const defsByFile = new Map<string, Array<{ symbolFull: string; nodeId: string; kind: string | null }>>();
  for (const symbol of defs.keys()) {
    if (symbol.startsWith('local ')) continue;
    // Parallel mode: the worker owning the winner document already bound
    // this symbol (shared createNodeAtDef) — no main-thread node scans.
    const node = pool ? (pool.defBinds.get(symbol) ?? null) : nodeAtDef(symbol);
    if (!node) continue; // unbound def: no node to hint at — no row (extraction gap, not ours to invent)
    let list = defsByFile.get(node.filePath);
    if (!list) defsByFile.set(node.filePath, (list = []));
    list.push({ symbolFull: symbol, nodeId: node.id, kind: node.kind });
  }
  const extByFile = new Map<string, Array<{ symbolFull: string; nodeId: string; edgeKind: string; firstLine: number | null; occCount: number }>>();
  for (const r of extRefAgg.values()) {
    let list = extByFile.get(r.filePath);
    if (!list) extByFile.set(r.filePath, (list = []));
    list.push({ symbolFull: r.symbolFull, nodeId: r.nodeId, edgeKind: r.edgeKind, firstLine: r.firstLine, occCount: r.occCount });
  }
  // Canonical order inside each file: run-to-run byte stability, as for edges.
  for (const list of defsByFile.values()) list.sort((a, b) => (a.symbolFull < b.symbolFull ? -1 : 1));
  for (const list of extByFile.values()) list.sort((a, b) => (a.symbolFull < b.symbolFull ? -1 : a.symbolFull > b.symbolFull ? 1 : a.edgeKind < b.edgeKind ? -1 : 1));
  const tPersist = Date.now();
  const persistTargets = [...new Set(coveredFiles)];
  const persistStep = Math.max(1, Math.floor(persistTargets.length / 10));
  const rawDb = (queries as unknown as { db: { transaction(fn: () => void): () => void } }).db;
  rawDb.transaction(() => {
    for (let i = 0; i < persistTargets.length; i++) {
      if (persistTargets.length >= 2048 && i > 0 && i % persistStep === 0) {
        console.log(`SCIP overlay: persisting rows — ${i}/${persistTargets.length} files`);
      }
      const filePath = persistTargets[i]!;
      queries.replaceScipRowsForFile(filePath, defsByFile.get(filePath) ?? [], extByFile.get(filePath) ?? []);
    }
  })();
  if (persistTargets.length >= 2048) {
    console.log(`SCIP overlay: persisted rows for ${persistTargets.length} files in ${Date.now() - tPersist}ms`);
  }
  return stats;
}
