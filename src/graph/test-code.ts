/**
 * Whether a symbol is test code, for the one-symbol explore answer.
 *
 * Three readings, cheapest first: the file path (`isTestFile`), the qualified
 * name (a nested `Tests` class, a `tests` module the extractor names), and, for
 * Rust, the source itself: `#[cfg(test)] mod tests { … }` lives inside `src/`,
 * and the extractor neither mints a node for the module nor prefixes the names
 * declared in it. The same holds for the module's out-of-line form,
 * `src/store/tests.rs` behind a `#[cfg(test)] mod tests;` in `src/store.rs`.
 *
 * Adapted from CodeGraph's `src/graph/test-code.ts`, with `blankRustCode` from
 * its `src/resolution/rust-scopes.ts` (colbymchenry/codegraph, MIT). Here the
 * Rust sources are loaded up front, in one batch.
 */
import type CodeGraph from '../index';
import type { Node } from '../types';
import { isTestFile } from '../search/query-utils';
import type { LineReader } from './symbol-references';

/** Name segments that make everything inside them test code. */
const TEST_SCOPE_SEGMENTS: ReadonlySet<string> = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'testing']);

/** `#[cfg(test)]`, or `test` as one condition of `#[cfg(all(…))]`. `not(test)` is neither. */
const CFG_TEST = /^#\[cfg\((?:test\)|all\((?:.*,\s*)?test\s*[,)])/;

/** How many parent modules are followed to find the one declared under a test `cfg`. */
const MAX_MODULE_DEPTH = 4;

/** A project file's source, or undefined when it can't be read. */
type SourceReader = (filePath: string) => string | undefined;

/** `isTestCode` for the nodes of one answer, with the Rust sources it needs read in one batch. */
export async function testCodeReading(cg: CodeGraph, reader: LineReader, nodes: readonly Node[]): Promise<(node: Node) => boolean> {
  const rustFiles = [...new Set(nodes.filter((n) => n.language === 'rust' && !isTestFile(n.filePath)).map((n) => n.filePath))];
  const sources = new Map<string, string>();
  if (rustFiles.length > 0) {
    const parents = new Set<string>();
    let level = rustFiles;
    for (let depth = 0; depth <= MAX_MODULE_DEPTH && level.length > 0; depth++) {
      level = [...new Set(level.flatMap((f) => declaringFiles(f)?.owners ?? []))].filter((f) => !parents.has(f));
      for (const f of level) parents.add(f);
    }
    // Most of those paths don't exist; only indexed ones are read.
    const indexed = [...await cg.getNodesInFilesBatched([...parents])].filter(([, inFile]) => inFile.length > 0).map(([f]) => f);
    const files = [...new Set([...rustFiles, ...indexed])];
    await reader.warm(files);
    for (const f of files) {
      const lines = await reader.lines(f);
      if (lines) sources.set(f, lines.join('\n'));
    }
  }
  const verdicts = new Map<string, boolean>();
  return (node) => {
    let verdict = verdicts.get(node.id);
    if (verdict === undefined) verdicts.set(node.id, (verdict = isTestCode(node, (f) => sources.get(f))));
    return verdict;
  };
}

function isTestCode(node: Node, readSource: SourceReader): boolean {
  if (isTestFile(node.filePath)) return true;
  if (node.qualifiedName.split(/[.:/\\#>]+/).some((segment) => TEST_SCOPE_SEGMENTS.has(segment.toLowerCase()))) return true;
  if (node.language !== 'rust') return false;
  const source = readSource(node.filePath);
  if (source !== undefined && inCfgTestModule(source, node.startLine)) return true;
  return inCfgTestFile(node.filePath, readSource);
}

/** The module a Rust file is, and the files that may declare it; null for a crate root. */
function declaringFiles(filePath: string): { name: string; owners: string[] } | null {
  const parts = filePath.split('/');
  const base = parts.pop()!;
  if (!base.endsWith('.rs') || base === 'lib.rs' || base === 'main.rs') return null;
  const name = base === 'mod.rs' ? parts.pop() : base.slice(0, -3);
  // Only a name Rust can declare is a module, and only such a name is ever
  // written into the declaration's pattern.
  if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || parts.length === 0) return null;
  const dir = parts.join('/');
  return { name, owners: [`${dir}.rs`, `${dir}/mod.rs`, `${dir}/lib.rs`, `${dir}/main.rs`] };
}

/**
 * `filePath` is a Rust module file its parent declares under a test `cfg`:
 * `src/store/tests.rs` behind `#[cfg(test)] mod tests;` in `src/store.rs`. A
 * module that such a file declares is test code too.
 */
function inCfgTestFile(filePath: string, readSource: SourceReader, depth = 0): boolean {
  const module = depth > MAX_MODULE_DEPTH ? null : declaringFiles(filePath);
  if (!module) return false;
  for (const owner of module.owners) {
    const source = readSource(owner);
    if (source === undefined) continue;
    const declared = rustModDeclaration(source, module.name);
    if (declared === 'cfg-test') return true;
    if (declared === 'plain' && inCfgTestFile(owner, readSource, depth + 1)) return true;
  }
  return false;
}

/** How `source` declares the out-of-line module `name` at its top level: under a test `cfg`, plainly, or not at all. */
function rustModDeclaration(source: string, name: string): 'cfg-test' | 'plain' | undefined {
  // `name` is an identifier (inCfgTestFile); `mod r#type;` loads `type.rs`.
  const decl = new RegExp(`^(?:pub(?:\\([^)]*\\))?\\s+)?mod\\s+(?:r#)?${name}\\s*;`);
  let armed = false;
  let found: 'plain' | undefined;
  for (const raw of blankRustCode(source).split('\n')) {
    const text = raw.trimEnd();
    // Indented: inside a block, where a `mod x;` loads a file further down.
    if (/^\s/.test(text)) { armed = false; continue; }
    if (CFG_TEST.test(text)) { armed = true; continue; }
    if (text.startsWith('#[') || text === '') continue;
    if (decl.test(text)) {
      if (armed) return 'cfg-test';
      found = 'plain';
    }
    armed = false;
  }
  return found;
}

/**
 * `line` (1-based) is inside a module declared under a test `cfg`. The
 * module's extent is its brace block, counted with comments and the contents
 * of strings and characters blanked, which is as far as a module-level reading
 * needs to go.
 */
function inCfgTestModule(source: string, line: number): boolean {
  const lines = blankRustCode(source).split('\n');
  let armed = false;
  for (let i = 0; i < lines.length && i < line; i++) {
    const text = lines[i]!.trim();
    if (CFG_TEST.test(text)) { armed = true; continue; }
    if (!armed) continue;
    if (text.startsWith('#[') || text === '') continue;
    armed = false;
    if (!/^(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/.test(text)) continue;
    // Walk the block: it ends on the line where its braces close.
    let depth = 0;
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]!) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth <= 0) {
        if (line - 1 > i && line - 1 <= j) return true;
        i = j;
        break;
      }
    }
  }
  return false;
}

const IDENT_CHAR = /[A-Za-z0-9_]/;

function isIdentChar(c: string | undefined): boolean {
  return c !== undefined && (IDENT_CHAR.test(c) || c.charCodeAt(0) > 127);
}

/**
 * Rust source with its comments, and the contents of its strings, raw
 * strings and character literals, blanked: offsets and newlines stay, so an
 * offset still maps to its line and column. A lifetime (`'a`) is no
 * character literal.
 */
function blankRustCode(src: string): string {
  const n = src.length;
  const parts: string[] = [];
  let last = 0;
  // `src[from, to)` as spaces, its newlines kept; the text before it as it is.
  const blank = (from: number, to: number): void => {
    if (to <= from) return;
    parts.push(src.slice(last, from));
    const chunk = src.slice(from, to);
    parts.push(chunk.includes('\n') ? chunk.replace(/[^\n]/g, ' ') : ' '.repeat(to - from));
    last = to;
  };
  const special = /[/"']/g;
  for (let m = special.exec(src); m; m = special.exec(src)) {
    const i = m.index;
    const c = src[i];
    const d = src[i + 1];
    if (c === '/') {
      if (d === '/') {
        const end = src.indexOf('\n', i);
        const to = end < 0 ? n : end;
        blank(i, to);
        special.lastIndex = to;
      } else if (d === '*') {
        let depth = 1;
        let j = i + 2;
        while (j < n && depth > 0) {
          if (src[j] === '/' && src[j + 1] === '*') { depth++; j += 2; }
          else if (src[j] === '*' && src[j + 1] === '/') { depth--; j += 2; }
          else j++;
        }
        blank(i, j);
        special.lastIndex = j;
      }
      continue;
    }
    if (c === '"') {
      // A raw string: `r"…"`, `r#"…"#`, also after a `b` or `c` prefix —
      // the `r` no end of a longer name.
      let k = i - 1;
      while (k >= 0 && src[k] === '#') k--;
      let p = k - 1;
      if (src[p] === 'b' || src[p] === 'c') p--;
      if (src[k] === 'r' && (p < 0 || !isIdentChar(src[p]))) {
        const close = `"${'#'.repeat(i - 1 - k)}`;
        const end = src.indexOf(close, i + 1);
        const to = end < 0 ? n : end;
        blank(i + 1, to);
        special.lastIndex = Math.min(n, to + close.length);
        continue;
      }
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      blank(i + 1, Math.min(j, n));
      special.lastIndex = Math.min(n, j + 1);
      continue;
    }
    // `'\n'`, `'\u{1F600}'`; `'x'`; a character outside the BMP; else a lifetime or a label.
    if (d === '\\') {
      const end = src.indexOf('\'', i + 3);
      if (end > 0 && end - i <= 12) {
        blank(i + 1, end);
        special.lastIndex = end + 1;
      }
    } else if (src[i + 2] === '\'' && d !== undefined && d !== '\n') {
      blank(i + 1, i + 2);
      special.lastIndex = i + 3;
    } else if (d !== undefined && /[\uD800-\uDBFF]/.test(d) && src[i + 3] === '\'') {
      blank(i + 1, i + 3);
      special.lastIndex = i + 4;
    }
  }
  parts.push(src.slice(last));
  return parts.join('');
}
