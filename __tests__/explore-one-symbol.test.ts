/**
 * spannercg_explore for a query that names ONE symbol.
 *
 * "What is X?", "who calls X?", "what breaks if X changes?" arrive as a one-name
 * query. Explore used to answer them with its ranked, budget-filling answer. They
 * now get the symbol's definition and every line that depends on it.
 *
 * The first part is CodeGraph's `__tests__/explore-one-symbol.test.ts`
 * (colbymchenry/codegraph #3423, #3428 and #3431, MIT), kept as close to it as
 * possible. The second part covers what SpannerCG adds: compiler (SCIP) data,
 * missing source, config keys and size limits.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { ToolHandler, getExploreOutputBudget } from '../src/mcp/tools';
import { parseOneSymbolQuery } from '../src/mcp/explore-one-symbol';

interface Project { dir: string; cg: CodeGraph }

async function project(prefix: string, files: Record<string, string>, scip?: number[][]): Promise<Project> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const cg = CodeGraph.initSync(dir);
  const scipIndexPath = path.join(dir, 'index.scip');
  if (scip) fs.writeFileSync(scipIndexPath, Buffer.from(scip.flat()));
  await cg.indexAll(scip ? { scipIndexPath } : {});
  return { dir, cg };
}

function destroy(p: Project | undefined): void {
  if (!p) return;
  p.cg.destroy();
  fs.rmSync(p.dir, { recursive: true, force: true });
}

async function explore(p: Project, query: string): Promise<string> {
  const result = await new ToolHandler(p.cg).execute('spannercg_explore', { query });
  expect(result.isError ?? false).toBe(false);
  return result.content?.[0]?.text ?? '';
}

describe('which queries name one symbol', () => {
  it.each([
    ['MODELS_MODULE_NAME', 'MODELS_MODULE_NAME'],
    ['toValidURL callers', 'toValidURL'],
    ['Engine.ServeHTTP callers', 'Engine.ServeHTTP'],
    ['`noWritten`', 'noWritten'],
    ['where is noWritten defined?', 'noWritten'],
    ['who calls toValidURL()', 'toValidURL'],
    ['what would break if BaseStorage changed', 'BaseStorage'],
    ['Who calls toValidURL?', 'toValidURL'],
    ['Engine ServeHTTP callers', 'Engine.ServeHTTP'],
    ['classes implementing Repo interface', 'Repo'],
  ])('%s → %s', (query, name) => {
    const asked = parseOneSymbolQuery(query);
    expect([asked?.qualifier, asked?.name].filter(Boolean).join('.')).toBe(name);
  });

  it.each([
    ['a flow: two names', 'mutateElement renderScene'],
    ['three names', 'Repo Cache save callers'],
    ['a question with other content words', 'how does the router dispatch requests'],
    ['no name at all', 'callers'],
    ['too short to be a name', 'ab'],
    ['a path', 'src/url.ts'],
  ])('%s → none', (_why, query) => {
    expect(parseOneSymbolQuery(query)).toBeNull();
  });
});

describe('the answer for one TypeScript symbol', () => {
  let ts: Project | undefined;
  beforeAll(async () => {
    ts = await project('codegraph-one-symbol-ts-', {
      'src/normalize.ts': [
        'export function normalize(value: string): string {',
        '  return value.trim();',
        '}',
        '',
      ].join('\n'),
      'src/url.ts': [
        "import { normalize } from './normalize';",
        '',
        'export const toValidURL = (link: string): string => {',
        '  const cleaned = normalize(link);',
        "  return cleaned.startsWith('/') ? `https://example.test${cleaned}` : cleaned;",
        '};',
        '',
      ].join('\n'),
      'src/render.ts': [
        "import { toValidURL } from './url';",
        '',
        'export function renderEmbed(link: string): string {',
        '  const src = toValidURL(link);',
        '  return `<iframe src="${src}"></iframe>`;',
        '}',
        '',
      ].join('\n'),
      'src/library.ts': [
        "import { toValidURL } from './url';",
        '',
        'export class Library {',
        '  load(url: string): Promise<Response> {',
        '    return fetch(toValidURL(url));',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/url.test.ts': [
        "import { toValidURL } from './url';",
        '',
        "describe('toValidURL', () => {",
        "  it('keeps absolute links', () => {",
        "    expect(toValidURL('https://a.test')).toBe('https://a.test');",
        '  });',
        '});',
        '',
      ].join('\n'),
      'src/constants.ts': [
        'export const SNAP_THRESHOLD = 30;',
        'export const OTHER_LIMIT = 5;',
        '',
      ].join('\n'),
      'src/snap.ts': [
        "import { SNAP_THRESHOLD } from './constants';",
        '',
        'export function snapToCenter(distance: number): boolean {',
        '  // Within SNAP_THRESHOLD pixels the text snaps to the center.',
        '  return distance < SNAP_THRESHOLD;',
        '}',
        '',
      ].join('\n'),
      'src/deep.ts': [
        'export function deepHelper(n: number): number {',
        '  return n * 2;',
        '}',
        '',
      ].join('\n'),
      'src/mid.ts': [
        "import { deepHelper } from './deep';",
        '',
        'export function mid(n: number): number {',
        '  return deepHelper(n) + 1;',
        '}',
        '',
      ].join('\n'),
      'src/mid.test.ts': [
        "import { mid } from './mid';",
        '',
        "it('adds one', () => {",
        '  expect(mid(1)).toBe(3);',
        '});',
        '',
      ].join('\n'),
      'src/widgets.ts': ['Alpha', 'Beta', 'Gamma', 'Delta'].map((name) => [
        `export class ${name}Widget {`,
        '  render(): string {',
        `    return '${name}';`,
        '  }',
        '}',
        '',
      ].join('\n')).join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(ts));

  it('shows the definition, then every caller with its function, line and text', async () => {
    const text = await explore(ts!, 'toValidURL callers');
    expect(text).toContain('**`toValidURL`** (function) — defined at `src/url.ts:3`');
    expect(text).toContain('3\texport const toValidURL = (link: string): string => {');
    expect(text).toContain('**Called by**');
    expect(text).toContain('- `renderEmbed` — `src/render.ts:4`: `const src = toValidURL(link);`');
    expect(text).toContain('- `Library.load` — `src/library.ts:5`: `return fetch(toValidURL(url));`');
    expect(text).toContain('**Calls** `normalize` (`src/normalize.ts:1`)');
  });

  it('is sized to the symbol, not to the budget', async () => {
    const text = await explore(ts!, 'toValidURL');
    const budget = getExploreOutputBudget((await ts!.cg.getStats()).fileCount);
    expect(text.length).toBeLessThan(budget.maxOutputChars / 4);
    // Nothing from files that only share a word with the name.
    expect(text).not.toContain('src/widgets.ts');
  });

  it('lists the sites in tests apart, by file and line, without their imports', async () => {
    const text = await explore(ts!, 'toValidURL');
    // Line 5 calls it; line 1 imports it and line 3 names it in a `describe` title.
    expect(text).toContain('plus 1 site in tests');
    expect(text).toMatch(/\*\*In tests\*\* \(1 site, 1 file\)\n- `src\/url\.test\.ts`: 5\n/);
    expect(text).not.toMatch(/Called by[^\n]*\n(?:- [^\n]*\n)*- [^\n]*url\.test\.ts/);
  });

  it('finds a constant\'s use inside a function the import alone links to the file', async () => {
    const text = await explore(ts!, 'SNAP_THRESHOLD');
    expect(text).toContain('**`SNAP_THRESHOLD`** (constant) — defined at `src/constants.ts:1`');
    expect(text).toContain('- `snapToCenter` — `src/snap.ts:5`: `return distance < SNAP_THRESHOLD;`');
    // The comment that names it is prose about it, not a use.
    expect(text).not.toContain('src/snap.ts:4');
    expect(text).toContain('**Imported or re-exported in** `src/snap.ts:1`');
  });

  it('says when tests reach a symbol only through its callers', async () => {
    const text = await explore(ts!, 'deepHelper');
    expect(text).toContain('- `mid` — `src/mid.ts:4`: `return deepHelper(n) + 1;`');
    expect(text).toMatch(/- `deepHelper` \(src\/deep\.ts:1\) — 2 callers in `src\/mid\.ts`; tested via callers: `src\/mid\.test\.ts`/);
  });

  it('leaves a name with more definitions than it can show to the ranked answer', async () => {
    const text = await explore(ts!, 'render');
    expect(text).not.toContain('— defined at');
    expect(text).toContain('**Exploration');
  });

  it('turns off with SPANNERCG_EXPLORE_ONE_SYMBOL=0', async () => {
    const before = process.env.SPANNERCG_EXPLORE_ONE_SYMBOL;
    process.env.SPANNERCG_EXPLORE_ONE_SYMBOL = '0';
    try {
      const text = await explore(ts!, 'toValidURL');
      expect(text).not.toContain('— defined at');
      expect(text).toContain('**Exploration');
    } finally {
      if (before === undefined) delete process.env.SPANNERCG_EXPLORE_ONE_SYMBOL;
      else process.env.SPANNERCG_EXPLORE_ONE_SYMBOL = before;
    }
  });

  it('keeps a query that names two symbols on the ranked answer', async () => {
    const text = await explore(ts!, 'toValidURL normalize');
    expect(text).not.toContain('— defined at');
  });
});

describe('the answer for one Python class', () => {
  let py: Project | undefined;
  beforeAll(async () => {
    py = await project('codegraph-one-symbol-py-', {
      'storage/__init__.py': '',
      'storage/base.py': [
        'class BaseStorage:',
        '    def __init__(self, request):',
        '        self.request = request',
        '',
        '    def _get(self):',
        '        raise NotImplementedError',
        '',
        '    def _store(self, messages):',
        '        raise NotImplementedError',
        '',
        '    def add(self, message):',
        '        self._store([message])',
        '',
      ].join('\n'),
      'storage/cookie.py': [
        'from storage.base import BaseStorage',
        '',
        '',
        'class CookieStorage(BaseStorage):',
        '    def _get(self):',
        '        return []',
        '',
        '    def _store(self, messages):',
        '        return messages',
        '',
      ].join('\n'),
      'storage/api.py': [
        'from storage.base import BaseStorage',
        '',
        'CHOSEN = None',
        '',
        'def make_storage(request):',
        '    """Build a BaseStorage for the request.',
        '',
        '    Any BaseStorage subclass works here.',
        '    """',
        '    # BaseStorage is abstract, so a subclass is picked.',
        '    if not issubclass(CHOSEN, BaseStorage):',
        '        raise TypeError("CHOSEN must be a BaseStorage")',
        '    return CHOSEN(request)',
        '',
      ].join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(py));

  it('counts a line that names it in code, not in a docstring, comment or string', async () => {
    const text = await explore(py!, 'BaseStorage');
    expect(text).toContain('- `make_storage` — `storage/api.py:11`: `if not issubclass(CHOSEN, BaseStorage):`');
    for (const prose of [6, 8, 10, 12]) expect(text).not.toContain(`storage/api.py:${prose}\``);
  });

  it('lists each subclass with the members it redefines', async () => {
    const text = await explore(py!, 'BaseStorage');
    expect(text).toContain('**`BaseStorage`** (class) — defined at `storage/base.py:1`');
    expect(text).toContain('**Extended by** (1 site, 1 file)');
    expect(text).toMatch(/- `CookieStorage` — `storage\/cookie\.py:4`: `class CookieStorage\(BaseStorage\):` — also defines `_get`, `_store`/);
    // The class's own body is the definition, not something that depends on it.
    expect(text).toContain('12\t        self._store([message])');
  });
});

describe('the answer for a Go value another package names', () => {
  let go: Project | undefined;
  beforeAll(async () => {
    go = await project('codegraph-one-symbol-go-', {
      'go.mod': 'module example.test/app\n\ngo 1.21\n',
      'binding/query.go': 'package binding\n\ntype queryBinding struct{}\n\nfunc (queryBinding) Name() string { return "query" }\n',
      // Two build-tag variants of one variable, as gin has: the resolver can't
      // pick between them, so `binding.Query` stays unresolved.
      'binding/binding.go': '//go:build !nomsgpack\n\npackage binding\n\nvar Query = queryBinding{}\n',
      'binding/binding_nomsgpack.go': '//go:build nomsgpack\n\npackage binding\n\nvar Query = queryBinding{}\n',
      'context.go': [
        'package app',
        '',
        'import "example.test/app/binding"',
        '',
        'func BindQuery(obj any) any {',
        '\treturn use(obj, binding.Query)',
        '}',
        '',
        'func use(obj any, b any) any { return b }',
        '',
      ].join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(go));

  // CodeGraph also lists `BindQuery` as a user of `Query` here. SpannerCG's index
  // records no reference for a Go value passed as an argument.
  it('lists the values that hold the type, not its own methods', async () => {
    const text = await explore(go!, 'queryBinding');
    expect(text).toContain('**Instantiated by** (2 sites, 2 files)');
    expect(text).toContain('- `Query` — `binding/binding.go:5`: `var Query = queryBinding{}`');
    // A method's receiver names the type it belongs to; that's not a use.
    expect(text).not.toContain('`queryBinding.Name` —');
  });
});

describe('the answer for one Rust function with unit tests', () => {
  let rs: Project | undefined;
  beforeAll(async () => {
    rs = await project('codegraph-one-symbol-rs-', {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': 'pub mod store;\npub mod api;\n',
      'src/store.rs': [
        'pub fn create_note() -> u32 { 1 }',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '    #[test]',
        '    fn checks_create_note() { let n = create_note(); assert_eq!(n, 1); }',
        '}',
        '',
      ].join('\n'),
      'src/api.rs': [
        'use crate::store::create_note;',
        'pub fn handler() -> u32 { create_note() }',
        '',
      ].join('\n'),
    });
  }, 120_000);
  afterAll(() => destroy(rs));

  it('counts a caller in a #[cfg(test)] module as a test, and production callers apart', async () => {
    const text = await explore(rs!, 'create_note');
    expect(text).toMatch(/\*\*Called by\*\* \(1 site, 1 file\)\n- `handler` — `src\/api\.rs:2`/);
    // Each test by name with its lines: "who calls it?" about tests is a list of tests.
    expect(text).toMatch(/\*\*In tests\*\* \(1 site, 1 file\)\n- `src\/store\.rs`: `checks_create_note` \(7\)/);
  });
});

/**
 * A dotted name that only a test's stand-in defines under that spelling
 * (#3428). `res.send = function send(body) {…}` is the project's `send`; a test
 * that builds `var res = { send: function (val) {…} }` defines a `res.send`
 * of its own, and that is the only node the dotted name finds. Answered as one
 * symbol, the test's mock was the whole answer and the project's function was
 * not mentioned.
 */
describe('a dotted name that only a test mock spells', () => {
  let p: Project | undefined;

  beforeAll(async () => {
    p = await project('codegraph-one-symbol-mock-', {
      'lib/response.js': [
        'var res = Object.create(null);',
        '',
        'res.send = function send(body) {',
        '  return body;',
        '};',
        '',
        'res.json = function json(obj) {',
        '  return this.send(JSON.stringify(obj));',
        '};',
        '',
        'module.exports = res;',
        '',
      ].join('\n'),
      'test/router.js': [
        'var res = {',
        '  send: function (val) {',
        '    return val;',
        '  }',
        '};',
        '',
        "res.send('x');",
        '',
        'var fake = {',
        '  onlyInTests: function (val) {',
        '    return val;',
        '  }',
        '};',
        '',
        "fake.onlyInTests('y');",
        '',
      ].join('\n'),
    });
  }, 120_000);

  afterAll(() => destroy(p));

  it('answers with the project\'s own definition, not only the mock', async () => {
    const text = await explore(p!, 'res.send');
    expect(text).toContain('lib/response.js');
    expect(text).toContain('res.send = function send(body) {');
    expect(text).not.toMatch(/defined at `test\/router\.js:\d+`; no references outside tests/);
  });

});


/**
 * A linked function's other lines that name the definition are sites too (a
 * type annotation beside the call, a second read of a constant). A line that
 * names an attribute, a field or a member of something else that is only
 * spelled the same is not (#3431): `self.prompt` is not the function `prompt`.
 */
describe('a line that names an attribute spelled like the definition', () => {
  const projects: Project[] = [];
  const build = async (prefix: string, files: Record<string, string>): Promise<Project> => {
    const p = await project(prefix, files);
    projects.push(p);
    return p;
  };
  const text = (...lines: string[]): string => lines.join('\n') + '\n';
  /** The lines under one heading of the answer, e.g. "Used by". */
  const listed = (answer: string, heading: string): string[] => {
    const lines = answer.split('\n');
    const at = lines.findIndex((l) => l.startsWith(`**${heading}**`));
    if (at < 0) return [];
    const out: string[] = [];
    for (let i = at + 1; i < lines.length && lines[i]!.startsWith('- '); i++) out.push(lines[i]!);
    return out;
  };

  afterAll(() => { for (const p of projects) destroy(p); });

  it('does not count `self.prompt` as a use of the function `prompt` (the report)', async () => {
    const p = await build('codegraph-one-symbol-attr-py-', {
      'pkg/__init__.py': '',
      'pkg/termui.py': text('def prompt(text):', '    return input(text)'),
      'pkg/core.py': text(
        'from .termui import prompt',
        '',
        '',
        'class Option:',
        '    def __init__(self, text):',
        '        self.prompt = text',
        '',
        '    def prompt_for_value(self):',
        '        assert self.prompt is not None',
        '        label = self.prompt.strip()',
        '        return prompt(label)',
      ),
    });
    const answer = await explore(p, 'prompt');
    expect(answer).toContain('1 site in 1 file depends on it');
    expect(listed(answer, 'Called by')).toEqual([expect.stringContaining('`pkg/core.py:11`: `return prompt(label)`')]);
    expect(listed(answer, 'Used by')).toEqual([]);
    expect(answer).not.toContain('self.prompt');
  }, 120_000);

  it('keeps a type annotation, a second read and a spread; drops a member of another value (TypeScript)', async () => {
    const p = await build('codegraph-one-symbol-attr-ts-', {
      'src/widget.ts': text('export class Widget {', '  size = 1;', '}', '', 'export const MAX_ITEMS = 10;'),
      'src/use.ts': text(
        "import { MAX_ITEMS, Widget } from './widget';",
        '',
        'export function build(holder: any): number {',
        '  const first = new Widget();',
        '  const second: Widget = first;',
        '  return holder.Widget + holder?.Widget + second.size;',
        '}',
        '',
        'export function clamp(n: number, box: any): number {',
        '  if (n > MAX_ITEMS) return 0;',
        '  const again = MAX_ITEMS + 1;',
        '  const rest = [...[MAX_ITEMS]];',
        '  return box.MAX_ITEMS + again + rest.length;',
        '}',
      ),
    });
    const widget = await explore(p, 'Widget');
    expect(listed(widget, 'Instantiated by')).toEqual([expect.stringContaining('`src/use.ts:4`')]);
    expect(listed(widget, 'Used by')).toEqual([expect.stringContaining('`src/use.ts:5`: `const second: Widget = first;`')]);
    const max = await explore(p, 'MAX_ITEMS');
    expect(listed(max, 'Used by').map((l) => /`src\/use\.ts:(\d+)`/.exec(l)?.[1])).toEqual(['10', '11', '12']);
  }, 120_000);

  it('keeps a use written with the definition\'s package or module in front (Go, Rust)', async () => {
    const go = await build('codegraph-one-symbol-attr-go-', {
      'go.mod': text('module example.com/app', '', 'go 1.21'),
      'binding/binding.go': text('package binding', '', 'func Query(s string) string { return s }'),
      'app/app.go': text(
        'package app',
        '',
        'import "example.com/app/binding"',
        '',
        'type Ctx struct{ Query string }',
        '',
        'func Run(c Ctx) string {',
        '\ta := binding.Query("x")',
        '\tf := binding.Query',
        '\treturn a + f("y") + c.Query',
        '}',
      ),
    });
    const query = await explore(go, 'Query');
    expect(query).toContain('2 sites in 1 file depend on it');
    expect(listed(query, 'Used by')).toEqual([expect.stringContaining('`app/app.go:9`: `f := binding.Query`')]);

    const rust = await build('codegraph-one-symbol-attr-rs-', {
      'Cargo.toml': text('[package]', 'name = "app"', 'version = "0.1.0"', 'edition = "2021"'),
      'src/limits.rs': text('pub const LIMIT: usize = 5;'),
      'src/main.rs': text(
        'mod limits;',
        'use limits::LIMIT;',
        '',
        'struct Cfg { size: usize }',
        '',
        'fn total(c: &Cfg, other: &Other) -> usize {',
        '    let mut n = 0;',
        '    for i in 0..LIMIT { n += i; }',
        '    let again = limits::LIMIT;',
        '    n + again + c.size + other.LIMIT',
        '}',
        '',
        'struct Other { LIMIT: usize }',
        '',
        'fn main() {}',
      ),
    });
    const limit = await explore(rust, 'LIMIT');
    const used = listed(limit, 'Used by').map((l) => /`src\/main\.rs:(\d+)`/.exec(l)?.[1]);
    expect(used).toContain('8'); // a range's end: `0..LIMIT`
    expect(used).toContain('9'); // through its module: `limits::LIMIT`
    expect(used).not.toContain('10'); // a field of another value: `other.LIMIT`
  }, 120_000);

  it('drops an instance variable and a `->` member (Ruby, C++)', async () => {
    const ruby = await build('codegraph-one-symbol-attr-rb-', {
      'lib/termui.rb': text('def prompt(text)', '  text', 'end'),
      'lib/option.rb': text(
        "require_relative 'termui'",
        '',
        'class Option',
        '  def ask(label)',
        '    @prompt = label',
        '    value = prompt(label)',
        '    value + @prompt',
        '  end',
        'end',
      ),
    });
    const rb = await explore(ruby, 'prompt');
    expect(rb).toContain('1 site in 1 file depends on it');
    expect(listed(rb, 'Used by')).toEqual([]);

    const cpp = await build('codegraph-one-symbol-attr-cpp-', {
      'src/termui.h': text('#pragma once', 'int prompt(int x);'),
      'src/termui.cpp': text('#include "termui.h"', 'int prompt(int x) { return x; }'),
      'src/use.cpp': text(
        '#include "termui.h"',
        '',
        'struct Opt { int prompt; };',
        '',
        'int ask(Opt* o, Opt& r) {',
        '    int a = prompt(1);',
        '    int b = o->prompt;',
        '    int c = r.prompt;',
        '    int d = ::prompt(2);',
        '    return a + b + c + d;',
        '}',
      ),
    });
    const cc = await explore(cpp, 'prompt');
    // `::prompt(2)` on line 9 has no edge here, so it is found in the text.
    expect(listed(cc, 'Called by').map((l) => /`src\/use\.cpp:(\d+)`/.exec(l)?.[1])).toEqual(['6']);
    expect(listed(cc, 'Used by').map((l) => /`src\/use\.cpp:(\d+)`/.exec(l)?.[1])).toEqual(['9']);
  }, 120_000);
});

// ---- What SpannerCG adds ---------------------------------------------------

const code = (...lines: string[]): string => lines.join('\n') + '\n';

describe('names, qualifiers and definitions', () => {
  let p: Project | undefined;
  beforeAll(async () => {
    const holders = (names: string[], member: string) => names
      .map((n) => code(`export class ${n} {`, `  ${member}(): number {`, '    return 1;', '  }', '}')).join('\n');
    p = await project('codegraph-one-symbol-names-', {
      'src/three.ts': holders(['LeftPane', 'RightPane', 'TopPane'], 'foldAway'),
      'src/four.ts': holders(['PaneA', 'PaneB', 'PaneC', 'PaneD'], 'slideOut'),
      'src/graph.ts': code(
        'export class CodeGraph {', '  getCallers(): number {', '    return 1;', '  }', '}', '',
        'export class Other {', '  getCallers(): number {', '    return 2;', '  }', '}', '',
        'export function askGraph(g: CodeGraph): number {', '  return g.getCallers();', '}', '',
        'export function askOther(o: Other): number {', '  return o.getCallers();', '}',
      ),
      'src/twice.ts': code("import { askGraph, askOther } from './graph';", '', 'export function askTwice(g: any): number {', '  const a = askGraph(g);', '  return a + askGraph(g);', '}'),
    });
  }, 120_000);
  afterAll(() => destroy(p));

  it('gives three definitions one section each, and leaves four to the ranked answer', async () => {
    const answer = await explore(p!, 'foldAway callers');
    expect(answer).toContain('**3 definitions named `foldAway`**');
    for (const n of ['LeftPane', 'RightPane', 'TopPane']) expect(answer).toContain(`**\`${n}.foldAway\`** (method) — defined at`);
    expect(await explore(p!, 'slideOut callers')).not.toContain('— defined at');
  });

  it('matches a qualifier by whole segments', async () => {
    const answer = await explore(p!, 'CodeGraph.getCallers callers');
    expect(answer).toContain('**`CodeGraph.getCallers`** (method) — defined at `src/graph.ts:2`');
    expect(answer).toContain('- `askGraph` — `src/graph.ts:14`: `return g.getCallers();`');
    expect(answer).not.toContain('askOther');
    expect(await explore(p!, 'CodeGraph getCallers callers')).toBe(answer);
    expect(await explore(p!, 'Graph.getCallers callers')).not.toContain('— defined at');
  });

  it('lists two calls from one caller as two lines', async () => {
    expect(await explore(p!, 'askGraph')).toContain(
      '**Called by** (2 sites, 1 file)\n- `askTwice` — `src/twice.ts:4`: `const a = askGraph(g);`\n- `askTwice` — `src/twice.ts:5`: `return a + askGraph(g);`');
  });

  it('leaves line numbers out when they are turned off', async () => {
    const before = process.env.SPANNERCG_EXPLORE_LINENUMS;
    process.env.SPANNERCG_EXPLORE_LINENUMS = '0';
    try {
      const answer = await explore(p!, 'askGraph');
      expect(answer).toContain('\nexport function askGraph(g: CodeGraph): number {');
      expect(answer).not.toContain('\texport function askGraph');
    } finally {
      if (before === undefined) delete process.env.SPANNERCG_EXPLORE_LINENUMS;
      else process.env.SPANNERCG_EXPLORE_LINENUMS = before;
    }
  });
});

describe('size limits', () => {
  let p: Project | undefined;
  beforeAll(async () => {
    const files: Record<string, string> = {
      'src/huge.ts': code('export class HugeService {', ...Array.from({ length: 150 }, (_, i) => code(
        `  operationNumber${i}(firstArgument: string, secondArgument: number, thirdArgument: boolean): string {`,
        `    return firstArgument + secondArgument + thirdArgument + ${i};`, '  }')), '}'),
    };
    for (const n of ['Red', 'Green', 'Blue']) {
      files[`src/${n}.ts`] = code(`export class ${n}Plan {`, '  recalculateAll(input: number): number {',
        ...Array.from({ length: 200 }, (_, i) => `    input = input + ${i}; // step ${i} of the ${n} plan`), '    return input;', '  }', '}');
      files[`src/use${n}.ts`] = code(`import { ${n}Plan } from './${n}';`,
        ...Array.from({ length: 30 }, (_, i) => code(`export function use${n}${i}(plan: ${n}Plan): number {`, `  return plan.recalculateAll(${i});`, '}')));
    }
    p = await project('codegraph-one-symbol-size-', files);
  }, 120_000);
  afterAll(() => destroy(p));

  it('keeps three large definitions with many callers under the budget, and says what is cut', async () => {
    const answer = await explore(p!, 'recalculateAll callers');
    expect(answer.length).toBeLessThanOrEqual(getExploreOutputBudget((await p!.cg.getStats()).fileCount).maxOutputChars);
    expect(answer.match(/^\*\*Called by\*\* \(30 sites, 1 file\)$/gm)).toHaveLength(3);
    expect(answer).toMatch(/… lines \d+-204 of `recalculateAll` elided — Read `src\/Red\.ts` from line \d+ for the rest/);
    expect(answer).toMatch(/\+\d+ more sites in 1 file: `src\/useRed\.ts` \(\d+\)/);
    // A cut list is not called complete.
    expect(answer).not.toContain('These are all');
  });

  it('shows a class of 150 members as an outline', async () => {
    const answer = await explore(p!, 'HugeService');
    expect(answer.length).toBeLessThanOrEqual(getExploreOutputBudget((await p!.cg.getStats()).fileCount).maxOutputChars);
    expect(answer).toContain('**Members** (150)');
    expect(answer).toMatch(/- \+\d+ more members/);
  });
});

describe('source that is changed, missing or secret', () => {
  let p: Project | undefined;
  afterEach(() => { destroy(p); p = undefined; });

  const FILES = {
    'src/target.ts': code('export function chosenTarget(n: number): number {', '  return n * 2;', '}'),
    'src/caller.ts': code("import { chosenTarget } from './target';", '', 'export function theCaller(): number {', '  return chosenTarget(21);', '}'),
  };
  const prepend = (rel: string): void => {
    const file = path.join(p!.dir, rel);
    fs.writeFileSync(file, '// INSERTED one\n// INSERTED two\n// INSERTED three\n// INSERTED four\n' + fs.readFileSync(file, 'utf8'));
  };

  it('leaves a changed definition file to the ranked answer, which handles those', async () => {
    p = await project('codegraph-one-symbol-stale-', FILES);
    prepend('src/target.ts');
    expect(await explore(p, 'chosenTarget callers')).not.toContain('— defined at');
  }, 120_000);

  it("gives a site without its text when the caller's file changed", async () => {
    p = await project('codegraph-one-symbol-stale-', FILES);
    prepend('src/caller.ts');
    const answer = await explore(p, 'chosenTarget callers');
    expect(answer).toContain('**Called by** (1 site, 1 file)\n- `theCaller` — `src/caller.ts:4`\n');
    expect(answer).not.toContain('INSERTED');
  }, 120_000);

  it('gives the signature and locations when there is no source to show', async () => {
    p = await project('codegraph-one-symbol-nosrc-', FILES);
    fs.rmSync(path.join(p.dir, 'src'), { recursive: true });
    const answer = await explore(p, 'chosenTarget callers');
    expect(answer).toContain('**Symbols & Signatures**');
    expect(answer).toContain('- `chosenTarget` (function) — src/target.ts:1-3');
    expect(answer).not.toContain('return n * 2');
    expect(answer).toContain('- `theCaller` — `src/caller.ts:4`\n');
    // It holds no text, so it does not claim to save a Read.
    expect(answer).not.toContain('Treat this as');
  }, 120_000);

  it('does not claim to replace a grep where unlinked references are not looked up (a remote index)', async () => {
    p = await project('codegraph-one-symbol-remote-', FILES);
    vi.spyOn(p.cg, 'getUnlinkedReferencesNamed').mockResolvedValue(null);
    const answer = await explore(p, 'chosenTarget callers');
    expect(answer).toContain('Ones it could not tie to a definition are not listed here.');
    expect(answer).not.toContain('Treat this as');
  }, 120_000);

  it('never shows the value of a config key (#383)', async () => {
    const SECRET = 'sk-live-do-not-print';
    p = await project('codegraph-one-symbol-secret-', {
      // Marks the project as Spring, which is what gets the config keys indexed.
      'pom.xml': code('<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId></dependency></dependencies></project>'),
      'src/main/resources/application.properties': code(`payment.gateway.secretToken=${SECRET}`),
      'src/main/java/Pay.java': code(
        'import org.springframework.beans.factory.annotation.Value;', '',
        'public class Pay {', '    @Value("${payment.gateway.secretToken}")', '    private String secretToken;', '}',
      ),
    });
    const keys = (await p.cg.getNodesByKind('constant')).filter((n) => n.language === 'properties');
    expect(keys.map((n) => n.name)).toContain('secretToken'); // the key is indexed, so the queries can reach it
    for (const query of ['secretToken', 'payment.gateway.secretToken', 'secretToken usages', 'Pay.secretToken callers', 'Pay']) {
      expect(await explore(p, query), query).not.toContain(SECRET);
    }
  }, 120_000);
});

describe('references no edge records', () => {
  const projects: Project[] = [];
  const build = async (files: Record<string, string>): Promise<Project> => {
    const p = await project('codegraph-one-symbol-unlinked-', files);
    projects.push(p);
    return p;
  };
  afterAll(() => projects.forEach(destroy));

  it('tells a Rust test module in its own file from production code', async () => {
    const answer = await explore(await build({
      'Cargo.toml': code('[package]', 'name = "demo"', 'version = "0.1.0"', 'edition = "2021"'),
      'src/lib.rs': code('pub mod store;'),
      'src/store.rs': code('pub fn create_note() -> u32 { 1 }', '', '#[cfg(test)]', 'mod checks;'),
      'src/store/checks.rs': code('use super::create_note;', '', 'fn verify_note() { create_note(); }'),
    }), 'create_note');
    expect(answer).toContain('no references outside tests');
    expect(answer).toMatch(/\*\*In tests\*\* \(1 site, 1 file\)\n- `src\/store\/checks\.rs`: `verify_note` \(3\)/);
  }, 120_000);

  it('lists a call on a value of unknown type apart, as one that may not reach it', async () => {
    const answer = await explore(await build({
      'src/cache.ts': code('export class PriceCache {', '  evictStale(): void {}', '}'),
      'src/job.ts': code('export function runJob(target: any): void {', '  target.inner.evictStale();', '}'),
    }), 'PriceCache.evictStale');
    const linked = answer.includes('**Called by**');
    const unlinked = answer.includes('**Other `evictStale` references the index could not tie to a definition** (1) — called on a value whose type');
    // The resolver may link a unique name by itself; it is shown once either way.
    expect([linked, unlinked].filter(Boolean)).toHaveLength(1);
    expect(answer).toContain('`runJob` — `src/job.ts:2`: `target.inner.evictStale();`');
  }, 120_000);
});

// ---- SCIP ------------------------------------------------------------------
// proto3 writer, as in scip-derived-bridges.test.ts.
function varint(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}
const lenDelim = (num: number, payload: number[]): number[] => [...varint((num << 3) | 2), ...varint(payload.length), ...payload];
const str = (num: number, s: string): number[] => lenDelim(num, [...Buffer.from(s, 'utf8')]);
const vint = (num: number, n: number): number[] => [...varint(num << 3), ...varint(n)];
const occurrence = (line: number, symbol: string, roles = 0): number[] =>
  lenDelim(2, [...lenDelim(8, [...vint(1, line), ...vint(2, 0), ...vint(3, 5)]), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
const symbolInfo = (symbol: string, implOf: string[]): number[] =>
  lenDelim(3, [...str(1, symbol), ...implOf.flatMap((s) => lenDelim(4, [...str(1, s), ...vint(3, 1)]))]);
const scipDocument = (relativePath: string, parts: number[][]): number[] => lenDelim(2, [...str(1, relativePath), ...parts.flat()]);

describe('with compiler (SCIP) data', () => {
  let p: Project | undefined;
  afterAll(() => destroy(p));

  const text = code;
  const S = {
    store: 'scip-java maven t 1 `Store`#',
    db: 'scip-java maven t 1 `DbStore`#',
    app: 'scip-java maven t 1 `App`#',
    storeList: 'scip-java maven t 1 `Store`#list().',
    dbList: 'scip-java maven t 1 `DbStore`#list().',
    appRun: 'scip-java maven t 1 `App`#run().',
    job: 'scip-java maven t 1 `Job`#',
    jobStore: 'scip-java maven t 1 `Job`#held.',
    jobRun: 'scip-java maven t 1 `Job`#sweep().',
  };

  beforeAll(async () => {
    p = await project('codegraph-one-symbol-scip-', {
      'Store.java': text('public interface Store {', '    void list();', '}'),
      'DbStore.java': text('public class DbStore implements Store {', '    public void list() { }', '}'),
      'App.java': text(
        'public class App {', '    void run(Store store) {', '        store.list();', '        store.list();', '    }', '}',
      ),
      'Job.java': text('public class Job {', '    private Store held;', '    void sweep() {', '        System.out.println(held);', '    }', '}'),
    }, [
      scipDocument('Job.java', [
        occurrence(0, S.job, 1), occurrence(1, S.jobStore, 1), occurrence(1, S.store), occurrence(2, S.jobRun, 1), occurrence(3, S.jobStore),
      ]),
      scipDocument('Store.java', [
        occurrence(0, S.store, 1), occurrence(1, S.storeList, 1),
        // scip-java records an override on both methods.
        symbolInfo(S.storeList, [S.dbList]),
      ]),
      scipDocument('DbStore.java', [
        occurrence(0, S.db, 1), occurrence(0, S.store), occurrence(1, S.dbList, 1),
        symbolInfo(S.db, [S.store]), symbolInfo(S.dbList, [S.storeList]),
      ]),
      scipDocument('App.java', [
        occurrence(0, S.app, 1), occurrence(1, S.appRun, 1), occurrence(1, S.store),
        occurrence(2, S.storeList), occurrence(3, S.storeList),
      ]),
    ]);
  }, 120_000);

  it('lists each compiler-recorded use once', async () => {
    const answer = await explore(p!, 'Store.list callers');
    expect(answer).toContain('**Called by** (2 sites, 1 file)\n- `App.run` — `App.java:3`: `store.list();`\n- `App.run` — `App.java:4`: `store.list();`');
    expect(answer).toContain('**Overridden by** (1 site, 1 file)\n- `DbStore.list` — `DbStore.java:2`');
  });

  it('never says the interface method overrides its own implementation', async () => {
    const answer = await explore(p!, 'DbStore.list callers');
    expect(answer).not.toContain('Overridden by');
    // The interface's method is listed the way CodeGraph lists it: as a marked, synthesized caller.
    expect(answer).toMatch(/\*\*Called by\*\* \(1 site, 1 file\)\n- `Store\.list` — `Store\.java:2`: `void list\(\);` \[.+\]/);
  });

  it('follows a field that holds the type to the code that uses it', async () => {
    expect(await explore(p!, 'Store usages')).toContain(
      '- `Job.held` — `Job.java:2`: `private Store held;`\n  - `held` is used by `Job.sweep` (`Job.java:4`)');
  });

  it('names a subclass once, not again for its supertype clause', async () => {
    const answer = await explore(p!, 'Store implementations');
    expect(answer).toContain('**Implemented by** (1 site, 1 file)\n- `DbStore` — `DbStore.java:1`: `public class DbStore implements Store {` — also defines `list`');
    expect(answer).not.toMatch(/\*\*Used by[^]*DbStore\.java/);
  });

  it('lists no parked reference from a file the compiler covers', async () => {
    const q = (p!.cg as unknown as { queries: { getFailedReferences(by: { tail: string }, limit: number): { total: number } } }).queries;
    expect(q.getFailedReferences({ tail: 'list' }, 10).total).toBe(0);
  });
});
