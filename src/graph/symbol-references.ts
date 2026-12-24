/**
 * Every place the code refers to one definition, line by line: what an agent
 * asking "who calls X" or "what uses X" would otherwise grep for, and then open
 * each hit to name its function.
 *
 * Adapted from CodeGraph's `src/graph/symbol-references.ts` (colbymchenry/codegraph
 * #3423 and #3519, MIT). Differences: reads are batched into a fixed number of
 * round trips for the remote backends, and compiler (SCIP) edges win over
 * tree-sitter ones.
 *
 * Built from the index's edges, plus three kinds of site no edge places:
 * - an edge that carries no line is placed by finding the name inside the
 *   referring symbol;
 * - where no compiler (SCIP) data covers a file, its other lines that name the
 *   definition are found in the text (a type annotation beside a call, a constant
 *   read inside a function the extractor linked only by the import);
 * - references the resolver could not tie to any definition. Those written as
 *   this definition's (`binding.Query`) are sites; the rest of the same name are
 *   listed apart, since each may or may not reach it.
 */
import type CodeGraph from '../index';
import type { Edge, EdgeKind, Node, NodeKind, UnresolvedReference } from '../types';

/** How a site depends on the definition, in the order an answer lists them. */
export type ReferenceRelation = 'extends' | 'implements' | 'overrides' | 'instantiates' | 'calls' | 'uses' | 'exports' | 'imports';

export const REFERENCE_RELATION_ORDER: readonly ReferenceRelation[] = [
  'extends', 'implements', 'overrides', 'instantiates', 'calls', 'uses', 'exports', 'imports',
];

const RELATION_OF: Partial<Record<EdgeKind, ReferenceRelation>> = {
  extends: 'extends',
  implements: 'implements',
  overrides: 'overrides',
  instantiates: 'instantiates',
  calls: 'calls',
  references: 'uses',
  type_of: 'uses',
  returns: 'uses',
  decorates: 'uses',
  exports: 'exports',
  imports: 'imports',
};

/** One line of code that depends on the definition. */
export interface ReferenceSite {
  relation: ReferenceRelation;
  filePath: string;
  /** 1-based line of the site; 0 when neither the edge nor the source places it. */
  line: number;
  /** The innermost symbol holding the site; null at file level. */
  owner: Node | null;
  /** The edge that links the site; absent for a use found in the source. */
  edge?: Edge;
}

export interface SymbolReferences {
  def: Node;
  /** Whether it is a member of a type, whose name is then not its own. */
  isMember: boolean;
  /** In relation order, then by file and line. */
  sites: ReferenceSite[];
  /** Same-named references the resolver could not tie to a definition, at most {@link MAX_UNLINKED}. */
  unlinked: UnresolvedReference[];
  /** How many of those there are; null where they are not looked up (a remote index). */
  unlinkedTotal: number | null;
  /** What the definition calls, once each. */
  callees: Array<{ node: Node; edge: Edge }>;
  /** The definition's own members, by line. */
  members: Node[];
}

/** File text for the collector and the renderer. */
export interface LineReader {
  /** Load these files in one round trip. */
  warm(filePaths: readonly string[]): Promise<void>;
  /** A file's lines, or null when they can't be read, trusted or shown. */
  lines(filePath: string): Promise<readonly string[] | null>;
}

/** Containers whose children are members: a member's name is not unique to it. */
export const MEMBER_CONTAINER_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum',
]);

const CALLABLE_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['function', 'method', 'component']);

/** Sources that stand for a whole file, so they name no owner. */
const FILE_LEVEL_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['file', 'namespace', 'module']);

/** Kinds that can hold a site — what a reader names as "the caller". */
const OWNER_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'function', 'method', 'component', 'class', 'struct', 'interface', 'trait', 'protocol',
  'enum', 'variable', 'constant', 'property', 'field', 'type_alias', 'route',
]);

/** Sources whose whole body is read for more lines naming the definition: small, single-purpose spans. */
const BODY_SCANNED_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'function', 'method', 'component', 'variable', 'constant', 'property', 'field',
]);

const BODY_SCANNED_RELATIONS: ReadonlySet<ReferenceRelation> = new Set<ReferenceRelation>(['calls', 'uses', 'instantiates']);

/**
 * Most linked bodies, and most importing files, read for lines no edge records.
 * Past it each dependent is still listed at its linked line.
 */
const MAX_SCANNED = 100;

/** Unlinked references kept for the answer, and the most read to fill it. */
export const MAX_UNLINKED = 10;
const MAX_UNLINKED_READ = 400;

/**
 * Most neighbouring symbols loaded. A hub with more than this is a survey, and
 * its node records alone can stall a remote client (see `warmCallNeighborhood`).
 */
const MAX_NEIGHBOURS = 8000;

/** Heuristic edges that run from an interface or base method to the method that implements it. */
const DISPATCH_SYNTHESIZERS: ReadonlySet<unknown> = new Set(['interface-impl', 'cpp-override']);

/** How a language writes comments and strings, for telling a use of a name from prose about it. */
interface Syntax {
  /** Line-comment openers. */
  line: readonly string[];
  /** Block openers and their closers, checked before line comments (`--[[` before `--`). */
  block: ReadonlyArray<readonly [string, string]>;
  /** Single-line string delimiters. */
  quotes: readonly string[];
}

const C_STYLE: Syntax = { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'"] };
const C_STYLE_TRIPLE: Syntax = { ...C_STYLE, block: [['/*', '*/'], ['"""', '"""']] };

/**
 * Languages with a known syntax. One missing here is scanned as written: its
 * comments and strings count, as they would for grep. Template languages
 * (Vue, Svelte, Astro) keep their quotes, since a template's attribute string
 * holds code (`:href="toValidURL(link)"`); Rust's `'` opens a lifetime, and
 * VB's opens a comment.
 */
const SYNTAX: Partial<Record<string, Syntax>> = {
  typescript: C_STYLE, javascript: C_STYLE, tsx: C_STYLE, jsx: C_STYLE, arkts: C_STYLE,
  java: C_STYLE_TRIPLE, kotlin: C_STYLE_TRIPLE, scala: C_STYLE_TRIPLE, swift: C_STYLE_TRIPLE, dart: C_STYLE_TRIPLE,
  c: C_STYLE, cpp: C_STYLE, objc: C_STYLE, csharp: C_STYLE, solidity: C_STYLE, cfscript: C_STYLE,
  go: { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'", '`'] },
  rust: { line: ['//'], block: [['/*', '*/']], quotes: ['"'] },
  php: { line: ['//', '#'], block: [['/*', '*/']], quotes: ['"', "'"] },
  python: { line: ['#'], block: [['"""', '"""'], ["'''", "'''"]], quotes: ['"', "'"] },
  ruby: { line: ['#'], block: [['=begin', '=end']], quotes: ['"', "'"] },
  r: { line: ['#'], block: [], quotes: ['"', "'"] },
  nix: { line: ['#'], block: [['/*', '*/']], quotes: ['"'] },
  terraform: { line: ['#', '//'], block: [['/*', '*/']], quotes: ['"'] },
  lua: { line: ['--'], block: [['--[[', ']]']], quotes: ['"', "'"] },
  luau: { line: ['--'], block: [['--[[', ']]']], quotes: ['"', "'"] },
  erlang: { line: ['%'], block: [], quotes: ['"'] },
  vbnet: { line: ["'"], block: [], quotes: ['"'] },
  vue: { line: ['//'], block: [['/*', '*/'], ['<!--', '-->']], quotes: [] },
  svelte: { line: ['//'], block: [['/*', '*/'], ['<!--', '-->']], quotes: [] },
  astro: { line: ['//'], block: [['/*', '*/'], ['<!--', '-->']], quotes: [] },
};

/**
 * The lines in `from..to` whose CODE satisfies `names` — not a comment, a
 * docstring or a string literal. An open block comment or docstring is carried
 * from one line to the next; a scan starts outside one.
 */
function codeMentionLines(
  lines: readonly string[],
  from: number,
  to: number,
  pattern: RegExp,
  language: string | undefined,
  names: (code: string) => boolean = (code) => pattern.test(code),
): number[] {
  const syntax = language ? SYNTAX[language] : undefined;
  const found: number[] = [];
  const state: { close: string | null } = { close: null };
  for (let ln = Math.max(1, from); ln <= Math.min(to, lines.length); ln++) {
    const text = lines[ln - 1]!;
    if (!syntax) {
      if (pattern.test(text) && names(text)) found.push(ln);
      continue;
    }
    // Cheap reject first: most lines don't name it at all, but a block that
    // opens on one must still be tracked.
    if (!pattern.test(text) && state.close === null && !syntax.block.some(([open]) => text.includes(open))) continue;
    if (names(codeOf(text, syntax, state))) found.push(ln);
  }
  return found;
}

/** `line` with its comments and strings blanked, given the block `state` it starts in. */
function codeOf(line: string, syntax: Syntax, state: { close: string | null }): string {
  let out = '';
  let i = 0;
  scan: while (i < line.length) {
    if (state.close !== null) {
      const end = line.indexOf(state.close, i);
      if (end < 0) return out;
      i = end + state.close.length;
      state.close = null;
      out += ' ';
      continue;
    }
    for (const [open, close] of syntax.block) {
      if (line.startsWith(open, i)) { state.close = close; i += open.length; continue scan; }
    }
    for (const opener of syntax.line) if (line.startsWith(opener, i)) return out;
    const ch = line[i]!;
    if (syntax.quotes.includes(ch)) {
      let j = i + 1;
      while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1;
      if (j >= line.length) return out; // an unclosed string runs to the end of the line
      i = j + 1;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** `name` as a whole word: not inside a longer identifier, in any script. */
function wholeNamePattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, 'u');
}

/** `->` reaches a member here; elsewhere it opens a return type or a lambda's body. */
const ARROW_MEMBER_LANGUAGES: ReadonlySet<string> = new Set(['c', 'cpp', 'objc', 'php']);
/** `::` names a scope here; elsewhere it is a slice (`xs[0::STEP]`), a cons or a type annotation. */
const SCOPE_OPERATOR_LANGUAGES: ReadonlySet<string> = new Set(['cpp', 'objc', 'rust', 'php', 'ruby', 'java', 'kotlin', 'csharp']);
/** `:` reaches a member (`obj:method()`, `mod:fun()`); elsewhere it is a type, a key or a label. */
const COLON_MEMBER_LANGUAGES: ReadonlySet<string> = new Set(['lua', 'luau', 'erlang']);
/** `.` joins strings (PHP) or ends a clause (Erlang) and reaches no member. */
const DOT_IS_NOT_MEMBER_LANGUAGES: ReadonlySet<string> = new Set(['php', 'erlang']);

const WORD_CHAR = /[\p{L}\p{N}_$]/u;

/**
 * What the mention of a name at `at` hangs on: '' when the name stands alone,
 * the word before the access when it is a member of something (`self` in
 * `self.prompt`, `binding` in `binding.Query`), and '?' for a member of an
 * expression (`f().prompt`, a `.prompt` that continues a chain) or a Ruby
 * instance variable (`@prompt`).
 *
 * Only an operator written right before the name counts: `a . b` with spaces
 * is as often composition or concatenation as a member. `..` is a range or a
 * spread, so `...rest` and `0..limit` stand alone.
 */
function qualifierAt(code: string, at: number, language: string | undefined): string {
  const lang = language ?? '';
  const two = code.slice(Math.max(0, at - 2), at);
  const one = two.slice(-1);
  let operator = 0;
  let scope = false;
  if (two === '->' && ARROW_MEMBER_LANGUAGES.has(lang)) operator = 2;
  else if (two === '::' && SCOPE_OPERATOR_LANGUAGES.has(lang)) { operator = 2; scope = true; }
  else if (one === ':' && two !== '::' && COLON_MEMBER_LANGUAGES.has(lang)) operator = 1;
  else if (one === '.' && two !== '..' && !DOT_IS_NOT_MEMBER_LANGUAGES.has(lang)) operator = 1;
  else if (one === '@' && lang === 'ruby') return '?';
  if (operator === 0) return '';
  let end = at - operator;
  while (end > 0 && '?!&'.includes(code[end - 1]!)) end--;
  let start = end;
  while (start > 0 && WORD_CHAR.test(code[start - 1]!)) start--;
  if (start < end) return code.slice(start, end);
  // `::name` with nothing in front is the global scope: the name itself.
  const before = code[end - 1];
  return scope && (before === undefined || !/[>)\]]/.test(before)) ? '' : '?';
}

/** What each mention of the name in `code` hangs on (see {@link qualifierAt}). */
function mentionQualifiers(code: string, everyMention: RegExp, language: string | undefined): string[] {
  const found: string[] = [];
  everyMention.lastIndex = 0;
  for (let m = everyMention.exec(code); m; m = everyMention.exec(code)) {
    found.push(qualifierAt(code, m.index, language));
    if (m[0].length === 0) everyMention.lastIndex++;
  }
  return found;
}

/**
 * The word a reference written `written` puts in front of `name`
 * (`termui` for `termui.prompt`, `binding` for `binding.Query`), or '' for
 * the bare name or a reference written some other way (an alias).
 */
function writtenQualifier(written: unknown, name: string): string {
  if (typeof written !== 'string' || written.length <= name.length || !written.endsWith(name)) return '';
  let end = written.length - name.length;
  while (end > 0 && !WORD_CHAR.test(written[end - 1]!)) end--;
  let start = end;
  while (start > 0 && WORD_CHAR.test(written[start - 1]!)) start--;
  return written.slice(start, end);
}

/** Files that stand for their folder: the module is the folder's name. */
const FOLDER_MODULE_FILES: ReadonlySet<string> = new Set(['index', 'mod', '__init__', 'init', 'lib', 'main']);

/**
 * The module a file is, as code elsewhere may write it in front of one of its
 * top-level names (`termui.prompt`, `limits::LIMIT`): the file's name, and
 * its folder's when the file stands for the folder. A Go file is part of its
 * folder's package.
 */
function moduleWords(def: Node): string[] {
  const parts = def.filePath.split(/[\\/]/).filter(Boolean);
  const stem = (parts[parts.length - 1] ?? '').split('.')[0] ?? '';
  const words = stem ? [stem] : [];
  const folder = parts[parts.length - 2];
  if (folder && (def.language === 'go' || FOLDER_MODULE_FILES.has(stem))) words.push(folder);
  return words;
}

/**
 * The innermost symbol of `nodes` (one file's) whose span holds `line`, or
 * null at file level. The narrowest span wins; on a tie, the later start (the
 * nested one).
 */
function innermostOwner(nodes: readonly Node[], line: number): Node | null {
  let best: Node | null = null;
  for (const n of nodes) {
    if (!OWNER_KINDS.has(n.kind)) continue;
    const end = n.endLine ?? n.startLine;
    if (n.startLine > line || end < line) continue;
    if (!best) { best = n; continue; }
    const span = end - n.startLine;
    const bestSpan = (best.endLine ?? best.startLine) - best.startLine;
    if (span < bestSpan || (span === bestSpan && n.startLine > best.startLine)) best = n;
  }
  return best;
}

/** Text order by code unit, so every machine and backend sorts alike. */
export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const rank = (r: ReferenceRelation): number => REFERENCE_RELATION_ORDER.indexOf(r);
const lineKey = (filePath: string, line: number): string => `${filePath}\0${line}`;
/** A compiler fact first, then a parsed edge, then a guess. */
const trust = (edge: Edge | undefined): number =>
  edge?.provenance === 'scip' ? 0 : edge?.provenance === 'heuristic' ? 2 : 1;

const isDispatchEdge = (e: Edge): boolean =>
  e.provenance === 'heuristic' && DISPATCH_SYNTHESIZERS.has(e.metadata?.synthesizedBy);

/** The incoming edges that become sites. */
const sitesEdges = (incoming: readonly Edge[]): Edge[] => incoming.filter((e) => RELATION_OF[e.kind] !== undefined);

/**
 * What code writes in front of `def`'s name to mean it, and nothing else, from
 * elsewhere: a member's class, or a Go top-level name's package. A module name
 * is left out: `config.get(…)` is as often a dict called `config`.
 */
function homeQualifiers(def: Node, container: Node | undefined): string[] {
  if (container) return [container.name];
  const folder = def.filePath.split(/[\\/]/).slice(-2, -1)[0];
  return def.language === 'go' && folder ? [folder] : [];
}

/**
 * Every site that refers to each of `defs`. Null when a definition has too many
 * neighbours to list, which the caller answers another way.
 */
export async function collectReferenceSites(
  cg: CodeGraph,
  defs: readonly Node[],
  reader: LineReader,
): Promise<SymbolReferences[] | null> {
  const defIds = defs.map((d) => d.id);
  const [incoming, outgoing] = await Promise.all([
    cg.getEdgesForNodesBatched(defIds, 'incoming'),
    cg.getEdgesForNodesBatched(defIds, 'outgoing'),
  ]);
  const wanted = new Set<string>();
  for (const edges of incoming.values()) for (const e of edges) wanted.add(e.source);
  for (const edges of outgoing.values()) for (const e of edges) wanted.add(e.target);
  if (wanted.size > MAX_NEIGHBOURS) return null;
  const nodes = await cg.getNodesByIdsBatched([...wanted]);
  const relatives = await classifyOverrides(cg, defIds, incoming, outgoing, nodes);

  const containerOf = (def: Node): Node | undefined => {
    const id = incoming.get(def.id)!.find((e) => e.kind === 'contains' && MEMBER_CONTAINER_KINDS.has(nodes.get(e.source)?.kind ?? 'file'))?.source;
    return id === undefined ? undefined : nodes.get(id);
  };

  // What each definition's sites are built from.
  const targets = await Promise.all(defs.map(async (def) => {
    const container = containerOf(def);
    const homes = homeQualifiers(def, container);
    const edges = sitesEdges(incoming.get(def.id)!).flatMap((e): Edge[] => {
      const other = e.kind === 'overrides' ? relatives.get(def.id)?.get(e.source) : undefined;
      if (other === 'base') return [];
      return [other === 'unclear' ? { ...e, kind: 'references' } : e];
    });

    // Text is read only where no compiler data covers the file, and only for a
    // name that is the definition's own: a member's name (`update`) is in every
    // file that calls some other type's `update`.
    const compilerFiles = new Set<string>();
    const linkedFiles = new Set<string>();
    const bodies = new Map<string, Node>();
    const importers = new Set<string>();
    for (const e of edges) {
      const source = nodes.get(e.source);
      if (!source) continue;
      if (e.provenance === 'scip') compilerFiles.add(source.filePath);
      const relation = RELATION_OF[e.kind]!;
      if (relation === 'imports') importers.add(source.filePath);
      else if (!FILE_LEVEL_KINDS.has(source.kind)) linkedFiles.add(source.filePath);
      if (BODY_SCANNED_RELATIONS.has(relation) && BODY_SCANNED_KINDS.has(source.kind) && source.id !== def.id) bodies.set(source.id, source);
    }
    const [written, sameName, failedImports] = await Promise.all([
      cg.getUnlinkedReferencesWritten(homes.flatMap((h) => [`${h}.${def.name}`, `${h}::${def.name}`]), MAX_UNLINKED_READ),
      cg.getUnlinkedReferencesNamed(def.name, MAX_UNLINKED_READ),
      container ? null : cg.getUnlinkedImportsNamed(def.name, MAX_UNLINKED_READ),
    ]);
    // An import written through the definition's module (`use limits::LIMIT`)
    // names its importer even when the resolver did not link it.
    const modules = moduleWords(def);
    const importedAs = (failedImports ?? []).filter((r) => r.filePath && modules.includes(writtenQualifier(r.referenceName, def.name)));
    for (const r of importedAs) importers.add(r.filePath!);
    return {
      def, container, homes, modules, edges, written, importedAs, sameName,
      scannedBodies: container ? [] : [...bodies.values()].filter((n) => !compilerFiles.has(n.filePath)).slice(0, MAX_SCANNED),
      scannedImporters: container ? [] : [...importers]
        .filter((f) => f !== def.filePath && !linkedFiles.has(f) && !compilerFiles.has(f)).sort(byText).slice(0, MAX_SCANNED),
    };
  }));

  // An edge from a class may sit in one of its members, so those files' symbols
  // are needed to name the innermost owner. A subclass is its own owner: a
  // property declared on the class's first line is not what extends the type.
  const ownerFiles = new Set<string>();
  const textFiles = new Set<string>();
  const needsOwner = (e: Edge, source: Node): boolean =>
    e.kind !== 'extends' && e.kind !== 'implements' && !CALLABLE_KINDS.has(source.kind) && !FILE_LEVEL_KINDS.has(source.kind);
  for (const t of targets) {
    for (const f of t.scannedImporters) { ownerFiles.add(f); textFiles.add(f); }
    for (const n of t.scannedBodies) { ownerFiles.add(n.filePath); textFiles.add(n.filePath); }
    for (const r of t.written ?? []) if (r.filePath) ownerFiles.add(r.filePath);
    for (const e of t.edges) {
      const source = nodes.get(e.source);
      if (!source) continue;
      if (needsOwner(e, source)) ownerFiles.add(source.filePath);
      if (!e.line && !FILE_LEVEL_KINDS.has(source.kind)) textFiles.add(source.filePath);
    }
  }
  const [fileNodes] = await Promise.all([
    cg.getNodesInFilesBatched([...ownerFiles]),
    reader.warm([...textFiles]),
  ]);
  const ownerAt = (source: Node, line: number): Node =>
    CALLABLE_KINDS.has(source.kind) ? source : innermostOwner(fileNodes.get(source.filePath) ?? [], line) ?? source;

  return Promise.all(targets.map(async ({ def, container, homes, modules, edges, written, importedAs, sameName, scannedBodies, scannedImporters }) => {
    const ownMembers = new Set(outgoing.get(def.id)!.filter((e) => e.kind === 'contains').map((e) => e.target));
    const pattern = wholeNamePattern(def.name);
    const everyMention = new RegExp(pattern.source, 'gu');
    /**
     * Whether a line's code names THIS definition: the bare name, or the name as
     * a member of something code writes to mean it (its package, its module, or a
     * word in `through`). `self.prompt`, `option.prompt` and `@prompt` name an
     * attribute that is spelled the same.
     */
    const namesIt = (language: string | undefined, through?: ReadonlySet<string>) => (code: string): boolean =>
      mentionQualifiers(code, everyMention, language).some((q) =>
        container !== undefined || q === '' || homes.includes(q) || modules.includes(q) || (through?.has(q) ?? false));

    // One site per file and line. When two edges land there, the relation listed
    // first keeps it, then the more trusted edge.
    const byLine = new Map<string, ReferenceSite>();
    const add = (site: ReferenceSite): void => {
      // A definition's own members naming it are part of it, not its dependents.
      if (site.relation === 'uses' && site.owner && ownMembers.has(site.owner.id)) return;
      const key = lineKey(site.filePath, site.line);
      const held = byLine.get(key);
      if (!held || rank(site.relation) < rank(held.relation)
          || (site.relation === held.relation && trust(site.edge) < trust(held.edge))) byLine.set(key, site);
    };

    /** What each linked symbol writes in front of the name (`termui` in `termui.prompt(…)`). */
    const writtenThrough = new Map<string, Set<string>>();
    for (const edge of edges) {
      const source = nodes.get(edge.source);
      if (!source) continue;
      const relation = RELATION_OF[edge.kind]!;
      const { filePath } = source;
      const through = writtenQualifier(edge.metadata?.refName, def.name);
      if (through) {
        const words = writtenThrough.get(source.id) ?? new Set<string>();
        writtenThrough.set(source.id, words.add(through));
      }
      if (FILE_LEVEL_KINDS.has(source.kind)) {
        // The definition's own file holds no import of it.
        if (relation !== 'imports' || filePath !== def.filePath) add({ relation, filePath, line: edge.line ?? 0, owner: null, edge });
        continue;
      }
      if (edge.line) {
        add({ relation, filePath, line: edge.line, owner: needsOwner(edge, source) ? ownerAt(source, edge.line) : source, edge });
        continue;
      }
      // No line on the edge: find the name in the referring symbol's code. The
      // edge is real, so when no line names the definition plainly, take the
      // lines that name it at all.
      const lines = await reader.lines(filePath);
      const end = source.endLine ?? source.startLine;
      let hits: number[] = [];
      if (lines) {
        hits = codeMentionLines(lines, source.startLine, end, pattern, source.language, namesIt(source.language, writtenThrough.get(source.id)));
        if (hits.length === 0) hits = codeMentionLines(lines, source.startLine, end, pattern, source.language);
      }
      for (const line of hits) add({ relation, filePath, line, owner: ownerAt(source, line), edge });
      if (hits.length === 0) add({ relation, filePath, line: 0, owner: source, edge });
    }

    for (const r of importedAs) add({ relation: 'imports', filePath: r.filePath!, line: r.line, owner: null });

    // The rest of a linked function's lines that name the definition.
    for (const source of scannedBodies) {
      const lines = await reader.lines(source.filePath);
      if (!lines) continue;
      const names = namesIt(source.language, writtenThrough.get(source.id));
      for (const line of codeMentionLines(lines, source.startLine, source.endLine ?? source.startLine, pattern, source.language, names)) {
        if (!byLine.has(lineKey(source.filePath, line))) add({ relation: 'uses', filePath: source.filePath, line, owner: ownerAt(source, line) });
      }
    }
    // Uses in a file whose import is the only edge it has.
    for (const filePath of scannedImporters) {
      const lines = await reader.lines(filePath);
      if (!lines) continue;
      const inFile = fileNodes.get(filePath) ?? [];
      const language = inFile[0]?.language;
      const imports = inFile.filter((n) => n.kind === 'import');
      for (const line of codeMentionLines(lines, 1, lines.length, pattern, language, namesIt(language))) {
        // The import statement names it too, and is a site of its own.
        if (imports.some((n) => n.startLine <= line && (n.endLine ?? n.startLine) >= line)) continue;
        if (!byLine.has(lineKey(filePath, line))) add({ relation: 'uses', filePath, line, owner: innermostOwner(inFile, line) });
      }
    }
    // Unlinked references written as this definition's (`binding.Query`).
    for (const r of written ?? []) {
      if (r.referenceKind === 'imports' || !r.filePath) continue;
      add({ relation: RELATION_OF[r.referenceKind as EdgeKind] ?? 'uses', filePath: r.filePath, line: r.line, owner: innermostOwner(fileNodes.get(r.filePath) ?? [], r.line) });
    }

    // One that is already a site is not unlinked.
    const isSite = (r: UnresolvedReference): boolean => byLine.has(lineKey(r.filePath ?? '', r.line));
    const unlinked = (sameName?.refs ?? []).filter((r) => !isSite(r));

    const callees = new Map<string, { node: Node; edge: Edge }>();
    for (const edge of outgoing.get(def.id)!) {
      const node = nodes.get(edge.target);
      if (!node || node.id === def.id || (edge.kind !== 'calls' && edge.kind !== 'instantiates')) continue;
      const held = callees.get(node.id);
      if (!held || trust(edge) < trust(held.edge)) callees.set(node.id, { node, edge });
    }
    return {
      def,
      isMember: container !== undefined,
      sites: sortSites(withoutSupertypeClauses([...byLine.values()], edges)),
      unlinked: unlinked.slice(0, MAX_UNLINKED),
      unlinkedTotal: sameName && sameName.total - (sameName.refs.length - unlinked.length),
      callees: [...callees.values()].sort((a, b) => (a.edge.line ?? 0) - (b.edge.line ?? 0) || byText(a.node.id, b.node.id)),
      members: outgoing.get(def.id)!.filter((e) => e.kind === 'contains').flatMap((e) => nodes.get(e.target) ?? [])
        .filter((n) => n.kind !== 'import' && n.kind !== 'export')
        .sort((a, b) => a.startLine - b.startLine || byText(a.id, b.id)),
    };
  }));
}

/** What another method is to a definition it shares an override with. */
type Relative = 'base' | 'override' | 'unclear';

/** Most supertype levels walked to tell a base method from an override. */
const MAX_SUPERTYPE_LEVELS = 4;

/**
 * scip-java writes an `overrides` edge both ways, so an edge that has its mirror
 * says only that the two methods are related, and read as is it would list an
 * interface's method as overriding its own implementation. The direction comes
 * from the synthesized dispatch edge (base to implementation), from the owning
 * types' supertypes, or from one owner being an interface and the other not.
 */
async function classifyOverrides(
  cg: CodeGraph,
  defIds: readonly string[],
  incoming: ReadonlyMap<string, readonly Edge[]>,
  outgoing: ReadonlyMap<string, readonly Edge[]>,
  nodes: ReadonlyMap<string, Node>,
): Promise<Map<string, Map<string, Relative>>> {
  const result = new Map<string, Map<string, Relative>>(defIds.map((id) => [id, new Map()]));
  const mirrored = defIds.flatMap((def) => {
    const out = new Set(outgoing.get(def)!.filter((e) => e.kind === 'overrides').map((e) => e.target));
    return [...new Set(incoming.get(def)!.filter((e) => e.kind === 'overrides' && out.has(e.source)).map((e) => e.source))]
      .map((other) => ({ def, other }));
  });
  const unknown = mirrored.filter(({ def, other }) => {
    if (incoming.get(def)!.some((e) => isDispatchEdge(e) && e.source === other)) result.get(def)!.set(other, 'base');
    else if (outgoing.get(def)!.some((e) => isDispatchEdge(e) && e.target === other)) result.get(def)!.set(other, 'override');
    else return true;
    return false;
  });
  if (unknown.length === 0) return result;

  const owners = await cg.getEdgesForNodesBatched([...new Set(unknown.flatMap((u) => [u.def, u.other]))], 'incoming');
  const ownerIds = [...new Set([...owners.values()].flat().filter((e) => e.kind === 'contains').map((e) => e.source))];
  const ownerNodes = new Map([...nodes, ...await cg.getNodesByIdsBatched(ownerIds)]);
  const ownerOf = (id: string): string | undefined =>
    owners.get(id)?.find((e) => e.kind === 'contains' && MEMBER_CONTAINER_KINDS.has(ownerNodes.get(e.source)?.kind ?? 'file'))?.source;
  const undecided = unknown.map(({ def, other }) => ({ def, other, defOwner: ownerOf(def), otherOwner: ownerOf(other) }));

  const supertypes = new Map<string, string[]>();
  let frontier = [...new Set(undecided.flatMap((u) => [u.defOwner, u.otherOwner]).filter((id) => id !== undefined))];
  for (let level = 0; level < MAX_SUPERTYPE_LEVELS && frontier.length > 0; level++) {
    for (const [id, edges] of await cg.getEdgesForNodesBatched(frontier, 'outgoing')) {
      supertypes.set(id, edges.filter((e) => e.kind === 'extends' || e.kind === 'implements').map((e) => e.target));
    }
    frontier = [...new Set(frontier.flatMap((id) => supertypes.get(id)!))].filter((id) => !supertypes.has(id));
  }
  const inherits = (type: string | undefined, from: string | undefined): boolean => {
    if (!type || !from) return false;
    const seen = new Set([type]);
    for (const id of seen) for (const parent of supertypes.get(id) ?? []) seen.add(parent);
    return type !== from && seen.has(from);
  };
  const isInterface = (id: string | undefined): boolean =>
    ['interface', 'trait', 'protocol'].includes((id && ownerNodes.get(id)?.kind) || '');
  for (const { def, other, defOwner, otherOwner } of undecided) {
    const relation: Relative = inherits(defOwner, otherOwner) ? 'base'
      : inherits(otherOwner, defOwner) ? 'override'
      : isInterface(otherOwner) && !isInterface(defOwner) ? 'base'
      : isInterface(defOwner) && !isInterface(otherOwner) ? 'override'
      : 'unclear';
    result.get(def)!.set(other, relation);
  }
  return result;
}

/**
 * SCIP records a supertype twice: an `implements`/`extends` edge on the
 * subclass's first line, and a plain reference (or a constructor call) on the
 * line of the supertype clause. The clause always leaves that second edge, so
 * when all of a subclass's uses are on one line, that line is the clause.
 */
function withoutSupertypeClauses(sites: ReferenceSite[], edges: readonly Edge[]): ReferenceSite[] {
  const subclasses = new Set<string>();
  const useLines = new Map<string, Set<number>>();
  for (const e of edges) {
    if (e.provenance !== 'scip') continue;
    if (e.kind === 'implements' || e.kind === 'extends') subclasses.add(e.source);
    if (e.kind === 'references' || e.kind === 'instantiates') {
      useLines.set(e.source, (useLines.get(e.source) ?? new Set<number>()).add(e.line ?? 0));
    }
  }
  return sites.filter((s) => !(
    (s.relation === 'uses' || s.relation === 'instantiates')
    && s.edge?.provenance === 'scip'
    && subclasses.has(s.edge.source)
    && useLines.get(s.edge.source)!.size === 1
  ));
}

function sortSites(sites: ReferenceSite[]): ReferenceSite[] {
  return sites.sort((a, b) =>
    rank(a.relation) - rank(b.relation)
    || byText(a.filePath, b.filePath)
    || a.line - b.line
    || byText(a.owner?.id ?? '', b.owner?.id ?? ''));
}
