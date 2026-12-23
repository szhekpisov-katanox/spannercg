/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SCIP overlay adapter tests — wire decoding, symbol parsing, and the
 * write-time partition semantics (scip edges land before resolution; covered
 * files' non-import refs are consumed; determinism on re-apply).
 *
 * SCIP fixtures are hand-encoded with a minimal proto3 writer below so the
 * tests exercise the adapter's real wire decoder without any dependency.
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { loadScipDocuments, parseSymbolName, applyScipOverlay } from '../src/extraction/scip-adapter';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

// ---- minimal proto3 writer (tests only) -----------------------------------

function varint(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}
function field(num: number, wireType: number): number[] {
  return varint((num << 3) | wireType);
}
function lenDelim(num: number, payload: number[] | Buffer): number[] {
  const bytes = Array.isArray(payload) ? payload : [...payload];
  return [...field(num, 2), ...varint(bytes.length), ...bytes];
}
function str(num: number, s: string): number[] {
  return lenDelim(num, Buffer.from(s, 'utf8'));
}
function vint(num: number, n: number): number[] {
  return [...field(num, 0), ...varint(n)];
}

/** Occurrence with the CURRENT encoding (single_line_range, field 8). */
function occurrence(line: number, startChar: number, endChar: number, symbol: string, roles = 0): number[] {
  const range = [...vint(1, line), ...vint(2, startChar), ...vint(3, endChar)];
  return lenDelim(2, [...lenDelim(8, range), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
/** Occurrence with the LEGACY packed `range` encoding (field 1). */
function legacyOccurrence(line: number, startChar: number, endChar: number, symbol: string, roles = 0): number[] {
  const packed = [...varint(line), ...varint(startChar), ...varint(endChar)];
  return lenDelim(2, [...lenDelim(1, packed), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
function relationship(symbol: string, isImplementation: boolean): number[] {
  return lenDelim(4, [...str(1, symbol), ...(isImplementation ? vint(3, 1) : [])]);
}
function symbolInfo(symbol: string, rels: number[][]): number[] {
  return lenDelim(3, [...str(1, symbol), ...rels.flat()]);
}
function document(relativePath: string, parts: number[][]): number[] {
  return lenDelim(2, [...str(1, relativePath), ...parts.flat()]);
}
function index(docs: number[][]): Buffer {
  return Buffer.from(docs.flat());
}

// ---- fixtures --------------------------------------------------------------

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-scip-test-'));
}

const A_TS = `export function greet(): string {
  return 'hi';
}
export class Base {
  run(): void {}
}
`;
const B_TS = `import { greet } from './a';
import { Base } from './a';
export function hello(): string {
  return greet();
}
export class Impl extends Base {
  run(): void {}
}
`;

// 0-based lines: a.ts greet def line 0, Base def line 3, Base.run line 4.
// b.ts hello def line 2, greet call line 3, Impl def line 5, Impl.run line 6.
const SYM = {
  greet: 'scip-typescript npm test 1.0.0 `a.ts`/greet().',
  base: 'scip-typescript npm test 1.0.0 `a.ts`/Base#',
  baseRun: 'scip-typescript npm test 1.0.0 `a.ts`/Base#run().',
  hello: 'scip-typescript npm test 1.0.0 `b.ts`/hello().',
  impl: 'scip-typescript npm test 1.0.0 `b.ts`/Impl#',
  implRun: 'scip-typescript npm test 1.0.0 `b.ts`/Impl#run().',
};

function writeFixtureScip(dir: string, opts: { legacyRanges?: boolean } = {}): string {
  const occ = opts.legacyRanges ? legacyOccurrence : occurrence;
  const buf = index([
    document('a.ts', [
      occ(0, 16, 21, SYM.greet, 1),
      occ(3, 13, 17, SYM.base, 1),
      occ(4, 2, 5, SYM.baseRun, 1),
    ]),
    document('b.ts', [
      occ(2, 16, 21, SYM.hello, 1),
      occ(3, 9, 14, SYM.greet), // greet() call inside hello
      occ(5, 13, 17, SYM.impl, 1),
      occ(5, 26, 30, SYM.base), // extends Base reference
      occ(6, 2, 5, SYM.implRun, 1),
      symbolInfo(SYM.impl, [relationship(SYM.base, true)]),
      symbolInfo(SYM.implRun, [relationship(SYM.baseRun, true)]),
    ]),
  ]);
  const p = path.join(dir, 'index.scip');
  fs.writeFileSync(p, buf);
  return p;
}

async function indexedProject(scip?: { legacyRanges?: boolean }): Promise<{ dir: string; cg: CodeGraph; scipPath: string }> {
  const dir = createTempDir();
  fs.writeFileSync(path.join(dir, 'a.ts'), A_TS);
  fs.writeFileSync(path.join(dir, 'b.ts'), B_TS);
  const scipPath = writeFixtureScip(dir, scip);
  const cg = await CodeGraph.init(dir, { index: false });
  return { dir, cg, scipPath };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

// ---- tests -----------------------------------------------------------------

describe('parseSymbolName', () => {
  it('parses method, type, and term descriptors', () => {
    expect(parseSymbolName('okhttp3/Route#equals().')).toEqual({ name: 'equals', shape: 'method' });
    expect(parseSymbolName('okhttp3/Route#')).toEqual({ name: 'Route', shape: 'type' });
    expect(parseSymbolName('okhttp3/internal/threadName.')).toEqual({ name: 'threadName', shape: 'term' });
  });

  it('takes the descriptor suffix of a fully-qualified symbol', () => {
    expect(parseSymbolName(SYM.greet)).toEqual({ name: 'greet', shape: 'method' });
    expect(parseSymbolName(SYM.base)).toEqual({ name: 'Base', shape: 'type' });
  });

  it.each([
    ['rust-analyzer cargo demo 0.1.0 impl#[Store]put().', 'put'],
    ['rust-analyzer cargo demo 0.1.0 impl#[`Wrap<T>`]get().', 'get'],
    ['rust-analyzer cargo demo 0.1.0 impl#[Store][Named]name().', 'name'],
    ['rust-analyzer cargo demo 0.1.0 run().', 'run'],
    ['pkg/`a]b`().', 'a]b'],
  ])('parses the method name in %s', (symbol, name) => {
    expect(parseSymbolName(symbol)).toEqual({ name, shape: 'method' });
  });

  it('rejects locals, packages and empty method names', () => {
    expect(parseSymbolName('impl#[Store]().')).toBeNull();
    expect(parseSymbolName('local 4')).toBeNull();
    expect(parseSymbolName('okhttp3/')).toBeNull();
  });

  it('unescapes backticked names', () => {
    expect(parseSymbolName('pkg/`weird name`().')).toEqual({ name: 'weird name', shape: 'method' });
  });
});

describe('SCIP wire decoding', () => {
  it('decodes documents, occurrences, and relationships (current encoding)', () => {
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const p = writeFixtureScip(dir);
    const docs = loadScipDocuments(p);
    expect(docs.map((d) => d.relativePath)).toEqual(['a.ts', 'b.ts']);
    const b = docs[1];
    expect(b.occurrences).toHaveLength(5);
    expect(b.occurrences[1]).toEqual({ line: 3, symbol: SYM.greet, roles: 0 });
    expect(b.symbols[0].relationships[0]).toEqual({ symbol: SYM.base, isImplementation: true });
  });

  it('decodes the legacy packed range encoding identically', () => {
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const docs = loadScipDocuments(writeFixtureScip(dir, { legacyRanges: true }));
    expect(docs[1].occurrences[1]).toEqual({ line: 3, symbol: SYM.greet, roles: 0 });
  });

  it('skips unknown length-delimited fields without desyncing', () => {
    // Regression: `this.pos += this.varint()` captured pos BEFORE the varint
    // advanced it, so skipped fields landed short (real scip-kotlinc output
    // carries enclosing-range fields 10/11 that the adapter skips).
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const enclosing = [...vint(1, 34), ...vint(2, 21), ...vint(3, 35), ...vint(4, 1)];
    const occWithUnknown = lenDelim(2, [
      ...lenDelim(8, [...vint(1, 3), ...vint(2, 9), ...vint(3, 14)]),
      ...lenDelim(11, enclosing), // multi_line_enclosing_range — unknown to the adapter
      ...str(2, SYM.greet),
    ]);
    const buf = index([document('x.ts', [occWithUnknown, occurrence(5, 0, 4, SYM.base, 1)])]);
    const p = path.join(dir, 'unknown.scip');
    fs.writeFileSync(p, buf);
    const docs = loadScipDocuments(p);
    expect(docs[0].occurrences).toHaveLength(2);
    expect(docs[0].occurrences[0]).toEqual({ line: 3, symbol: SYM.greet, roles: 0 });
    expect(docs[0].occurrences[1]).toEqual({ line: 5, symbol: SYM.base, roles: 1 });
  });
});

describe('multi-input loading (mixed-language repos)', () => {
  it('unions documents across inputs; later input wins per relative_path', () => {
    const dir = createTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    // artifact 1: docs for a.ts and b.ts (b.ts with only the def occurrence)
    const art1 = path.join(dir, 'java-like.scip');
    fs.writeFileSync(art1, index([
      document('a.ts', [occurrence(0, 16, 21, SYM.greet, 1)]),
      document('b.ts', [occurrence(2, 16, 21, SYM.hello, 1)]),
    ]));
    // artifact 2 (a second toolchain): fresher b.ts doc with the greet call too
    const art2 = path.join(dir, 'kotlin-like.scip');
    fs.writeFileSync(art2, index([
      document('b.ts', [occurrence(2, 16, 21, SYM.hello, 1), occurrence(3, 9, 14, SYM.greet)]),
    ]));
    const docs = loadScipDocuments([art1, art2]);
    expect(docs.map((d) => d.relativePath)).toEqual(['a.ts', 'b.ts']);
    // later artifact's b.ts won: it has 2 occurrences, not 1
    expect(docs[1].occurrences).toHaveLength(2);
  });
});

describe('applyScipOverlay (write-time partition)', () => {
  it('binds a Rust call to the impl method through SCIP', async () => {
    const dir = createTempDir();
    fs.writeFileSync(path.join(dir, 'lib.rs'), `struct Store;
impl Store {
    fn put(&self) {}
}
fn run(store: &Store) {
    store.put();
}
`);
    const put = 'rust-analyzer cargo demo 0.1.0 impl#[Store]put().';
    const scipPath = path.join(dir, 'index.scip');
    fs.writeFileSync(scipPath, index([
      document('lib.rs', [occurrence(2, 7, 10, put, 1), occurrence(5, 10, 13, put)]),
    ]));
    const cg = await CodeGraph.init(dir, { index: false });
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({ scipIndexPath: scipPath });

    const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
    const nodes = queries.getNodesByFile('lib.rs');
    const caller = nodes.find((n) => n.name === 'run')!;
    const method = nodes.find((n) => n.name === 'put')!;
    const calls = (await cg.getOutgoingEdges(caller.id)).filter((e) => e.kind === 'calls');
    expect(calls).toMatchObject([{ target: method.id, provenance: 'scip' }]);
  });

  it('creates compiler-resolved edges attached to existing nodes', async () => {
    const { dir, cg, scipPath } = await indexedProject();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({ scipIndexPath: scipPath });

    const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
    const hello = queries.getNodesByFile('b.ts').find((n) => n.kind === 'function' && n.name === 'hello');
    const greet = queries.getNodesByFile('a.ts').find((n) => n.kind === 'function' && n.name === 'greet');
    expect(hello && greet).toBeTruthy();
    const callEdge = (await cg.getOutgoingEdges(hello!.id)).find(
      (e) => e.kind === 'calls' && e.target === greet!.id
    );
    expect(callEdge).toBeTruthy();
    expect(callEdge!.provenance).toBe('scip');
    expect((callEdge!.metadata as { resolvedBy?: string }).resolvedBy).toBe('scip-overlay');
  });

  it('maps type-level implementation to extends and method-level to overrides', async () => {
    const { dir, cg, scipPath } = await indexedProject();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({ scipIndexPath: scipPath });

    const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
    const impl = queries.getNodesByFile('b.ts').find((n) => n.kind === 'class' && n.name === 'Impl');
    const base = queries.getNodesByFile('a.ts').find((n) => n.kind === 'class' && n.name === 'Base');
    const edges = await cg.getOutgoingEdges(impl!.id);
    // Base is a class (not interface) → SCIP is_implementation maps to extends.
    expect(edges.some((e) => e.kind === 'extends' && e.target === base!.id && e.provenance === 'scip')).toBe(true);

    const implRun = queries.getNodesByFile('b.ts').find((n) => n.kind === 'method' && n.name === 'run');
    const baseRun = queries.getNodesByFile('a.ts').find((n) => n.kind === 'method' && n.name === 'run');
    const runEdges = await cg.getOutgoingEdges(implRun!.id);
    expect(runEdges.some((e) => e.kind === 'overrides' && e.target === baseRun!.id && e.provenance === 'scip')).toBe(true);
  });

  it('consumes covered files’ non-import refs but keeps imports edges', async () => {
    const { dir, cg, scipPath } = await indexedProject();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({ scipIndexPath: scipPath });

    // imports edges survive (consumption excludes reference_kind 'imports').
    const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
    const bFile = queries.getNodesByFile('b.ts').find((n) => n.kind === 'file');
    const importEdges = (await cg.getOutgoingEdges(bFile!.id)).filter((e) => e.kind === 'imports');
    expect(importEdges.length).toBeGreaterThan(0);
  });

  it('is deterministic and idempotent on re-apply', async () => {
    const { dir, cg, scipPath } = await indexedProject();
    cleanups.push(() => { cg.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });
    await cg.indexAll({ scipIndexPath: scipPath });

    const queries = (cg as unknown as { queries: import('../src/db/queries').QueryBuilder }).queries;
    const before = queries.getNodeAndEdgeCount();
    const stats = await applyScipOverlay(queries, scipPath, dir);
    const after = queries.getNodeAndEdgeCount();
    expect(after.edges).toBe(before.edges); // INSERT OR IGNORE — no dupes
    expect(after.nodes).toBe(before.nodes); // overlay never mints nodes
    expect(stats.edges).toBeGreaterThan(0);
  });
});
