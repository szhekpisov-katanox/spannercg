/**
 * spannercg_explore's answer to a query that names ONE symbol.
 *
 * "What is X?", "who calls X?" and "what breaks if X changes?" reach explore as
 * a one-name query. The general path ranks files by their words and fills its
 * budget (up to 24,000 characters) with code around the name. This answer is the
 * definition's source and every line that depends on it, each with the symbol it
 * sits in and the line's text. It is as long as the symbol's use is, not as long
 * as the budget.
 *
 * Adapted from CodeGraph's `src/mcp/explore-one-symbol.ts` (colbymchenry/codegraph
 * #3423 and #3519, MIT), and kept close to it. What differs:
 * - everything the answer needs is loaded in batches before it is composed, for
 *   the remote backends;
 * - `Type member callers` names `Type.member`, which is how agents often write it;
 * - the blast-radius section other explore answers carry is kept;
 * - a repo without stored source gets signatures and locations.
 */
import type CodeGraph from '../index';
import type { Edge, Node, NodeKind } from '../types';
import { isTestFile } from '../search/query-utils';
import { isGeneratedFile } from '../extraction/generated-detection';
import { testCodeReading } from '../graph/test-code';
import {
  byText,
  collectReferenceSites,
  MEMBER_CONTAINER_KINDS,
  type LineReader,
  type ReferenceRelation,
  type ReferenceSite,
  type SymbolReferences,
} from '../graph/symbol-references';

/** The relation asked for. Only with one of these do two names read as `Type member`. */
const RELATION_WORDS: ReadonlySet<string> = new Set([
  'caller', 'callers', 'callee', 'callees', 'call', 'calls', 'called', 'calling',
  'use', 'uses', 'used', 'usage', 'usages', 'using', 'user', 'users',
  'reference', 'references', 'referenced', 'referencing', 'ref', 'refs',
  'dependent', 'dependents', 'depend', 'depends', 'dependency', 'dependencies',
  'impact', 'blast', 'radius', 'affect', 'affects', 'affected', 'break', 'breaks',
  'implement', 'implements', 'implementing',
  'implementation', 'implementations', 'implemented', 'implementer', 'implementers',
  'extend', 'extends', 'extending',
  'subclass', 'subclasses', 'override', 'overrides', 'overriding', 'overridden',
  'instantiated', 'instantiation', 'instantiations', 'instances', 'instance',
  'import', 'imports', 'imported', 'importer', 'importers',
]);

/**
 * The other words a one-symbol question carries besides the name. Lowercase
 * only: `User` or `Value` written by the agent is a name, never one of these.
 */
const QUESTION_WORDS: ReadonlySet<string> = new Set([
  'definition', 'defined', 'define', 'defines', 'declaration', 'declared', 'declare', 'declares',
  'value', 'type', 'signature', 'source', 'body', 'code',
  'class', 'classes', 'interface', 'interfaces', 'function', 'functions', 'method', 'methods',
  'struct', 'enum', 'trait', 'constant', 'variable',
  'site', 'sites', 'location', 'locations', 'place', 'places', 'occurrences',
  'what', 'where', 'who', 'which', 'how', 'is', 'are', 'was', 'the', 'a', 'an', 'of', 'to',
  'in', 'on', 'by', 'for', 'from', 'and', 'or', 'it', 'its', 'this', 'that', 'does', 'do',
  'all', 'every', 'any', 'find', 'show', 'list', 'if', 'would', 'when', 'change', 'changes',
  'changed', 'changing', 'work', 'works',
]);

/** Question words that may open a sentence with a capital; any other capitalised word is a name (`Call`, `Value`). */
const SENTENCE_OPENERS: ReadonlySet<string> = new Set([
  'who', 'what', 'where', 'which', 'how', 'find', 'show', 'list', 'all', 'callers', 'usages', 'implementations',
]);

/** A name as code writes it, qualified or not, of at least three characters. */
const NAME = /^(?=.{3})[\p{L}\p{Nl}_$][\p{L}\p{N}\p{M}_$]*(?:(?:::|\.)[\p{L}\p{N}\p{M}_$]+)*$/u;

export interface OneSymbolQuery {
  name: string;
  /** What the query writes in front of the name: `Type` in `Type.foo` and in `Type foo callers`. */
  qualifier?: string;
}

/**
 * The one symbol an explore query asks about, or null when it names none or
 * several. `foo callers`, `Type.foo` and "where is foo defined?" each name one;
 * a bag of names (a flow) or a question with other content words does not.
 */
export function parseOneSymbolQuery(query: string): OneSymbolQuery | null {
  const names: string[] = [];
  let asksForRelation = false;
  const tokens = query.split(/[\s,;?!]+/)
    .map((raw) => raw.replace(/^[`'"([{<]+/, '').replace(/(?:\(\))?[`'")\]}>.:]*$/, '').replace(/\(\)$/, ''))
    .filter(Boolean);
  for (const [i, token] of tokens.entries()) {
    const word = token.toLowerCase();
    if (token === word || (i === 0 && SENTENCE_OPENERS.has(word))) {
      if (RELATION_WORDS.has(word)) { asksForRelation = true; continue; }
      if (QUESTION_WORDS.has(word)) continue;
    }
    names.push(token);
    if (names.length > 2) return null;
  }
  if (names.length === 0 || !names.every((n) => NAME.test(n))) return null;
  if (names.length === 2 && !asksForRelation) return null;
  const parts = names[names.length - 1]!.split(/::|\./);
  if (names.length === 2 && parts.length > 1) return null;
  const name = parts.pop()!;
  const qualifier = names.length === 2 ? names[0] : parts.join('.');
  return qualifier ? { name, qualifier } : { name };
}

/** Node kinds a one-symbol answer can be about. */
const DEFINITION_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'function', 'method', 'component', 'class', 'struct', 'interface', 'trait', 'protocol',
  'enum', 'type_alias', 'variable', 'constant', 'property', 'field', 'enum_member',
]);

/** Definitions per answer: more is an overloaded name, which the general path ranks. */
export const MAX_ONE_SYMBOL_DEFINITIONS = 3;

/** Path roots that name no container of their own. */
const PATH_ROOTS: ReadonlySet<string> = new Set(['crate', 'super', 'self']);

/**
 * Whether `node` is defined inside `qualifier`. Whole segments only: `Graph`
 * never matches `CodeGraph`. A top-level symbol is also qualified by its file or
 * folder, the way Rust, Python and Go write a module (`stage_apply::run`).
 */
function isInside(node: Node, qualifier: string): boolean {
  const wanted = qualifier.split(/::|\./).filter((p) => p && !PATH_ROOTS.has(p));
  const own = node.qualifiedName.split(/::|\./).slice(0, -1);
  if (wanted.length <= own.length && wanted.every((p, i) => p === own[own.length - wanted.length + i])) return true;
  if (own.length > 0) return false;
  const segments = node.filePath.split('/').map((s) => s.replace(/\.[^.]+$/, ''));
  return wanted.every((p) => segments.includes(p));
}

/**
 * What the query's symbol is: its hand-written, non-test definitions when it has
 * any, else all of them. Null for none, or for more than one answer can hold.
 *
 * Null too for a qualified name that only tests define while the project defines
 * its last part: a test's `var res = { send: … }` is the only `res.send`, but the
 * project's `res.send = function send(…)` is a node named `send`.
 */
export async function oneSymbolDefinitions(cg: CodeGraph, asked: OneSymbolQuery): Promise<Node[] | null> {
  const named = (await cg.getNodesByName(asked.name)).filter((n) => DEFINITION_KINDS.has(n.kind));
  let nodes = asked.qualifier ? named.filter((n) => isInside(n, asked.qualifier!)) : named;
  if (nodes.length === 0) return null;
  const handWritten = nodes.filter((n) => !isGeneratedFile(n.filePath));
  if (handWritten.length > 0) nodes = handWritten;
  const production = nodes.filter((n) => !isTestFile(n.filePath));
  if (production.length > 0) nodes = production;
  else if (asked.qualifier && named.some((n) => !isTestFile(n.filePath))) return null;
  if (nodes.length > MAX_ONE_SYMBOL_DEFINITIONS) return null;
  return nodes.sort((a, b) => byText(a.filePath, b.filePath) || a.startLine - b.startLine || byText(a.id, b.id));
}

/** What the renderer needs from the tool handler. */
export interface OneSymbolContext {
  cg: CodeGraph;
  /** Hard cap on the answer, in characters (the project tier's explore ceiling). */
  maxChars: number;
  /** Source characters the definitions' bodies may take, together. */
  bodyChars: number;
  /** Prefix source lines with their numbers. */
  lineNumbers: boolean;
  reader: LineReader;
  /** The label a synthesized (dynamic-dispatch) edge carries, or null for a parsed one. */
  synthNote: (edge: Edge) => string | null;
  /** The blast-radius section for the definitions, or ''. It says which tests reach them. */
  blastRadius: string;
}

/** List caps, halved until the answer fits. */
interface Caps {
  sites: number;
  testFiles: number;
  /** Tests named across all test files. */
  testOwners: number;
  unlinked: number;
  holders: number;
  holderSites: number;
  callees: number;
  members: number;
}

const FULL_CAPS: Caps = {
  sites: 40, testFiles: 12, testOwners: 60, unlinked: 10,
  holders: 3, holderSites: 8, callees: 12, members: 80,
};

/** Lines listed for one test before "+N more". */
const MAX_LINES_PER_TEST = 5;
const MAX_SITE_TEXT = 160;
/** Files named with a count once a list is cut. */
const MAX_REST_FILES = 12;

const RELATION_TITLE: Record<ReferenceRelation, string> = {
  extends: 'Extended by',
  implements: 'Implemented by',
  overrides: 'Overridden by',
  instantiates: 'Instantiated by',
  calls: 'Called by',
  uses: 'Used by',
  exports: 'Re-exported by',
  imports: 'Imported by',
};

/** Kinds whose uses are worth one more hop: a value that hands the definition on. */
const HOLDER_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['variable', 'constant', 'property', 'field']);
/** Callable kinds: these get their callees listed. */
const CALLABLE_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(['function', 'method', 'component']);
/** Languages that write a member path with `::` (everyone else reads `.`). */
const DOUBLE_COLON_LANGUAGES: ReadonlySet<string> = new Set(['rust', 'cpp', 'c', 'php']);

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const isEntry = (s: ReferenceSite): boolean => s.relation === 'imports' || s.relation === 'exports';
const at = (filePath: string, line: number): string => `\`${filePath}${line > 0 ? `:${line}` : ''}\``;

/** `PriceCache.invalidate` — a symbol the way its language spells a member path, without its package. */
function displayName(node: Node): string {
  const parts = (node.qualifiedName || node.name).split('::');
  while (parts.length > 1 && parts[0]!.includes('.')) parts.shift();
  return parts.join(DOUBLE_COLON_LANGUAGES.has(node.language) ? '::' : '.');
}

/** `text` as inline code, whatever backticks it holds. */
function inlineCode(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** What the answer reads, loaded before it is composed. */
interface Loaded {
  lines: ReadonlyMap<string, readonly string[] | null>;
  isTest: (node: Node) => boolean;
  /** The member names of each listed subclass or implementer. */
  memberNames: ReadonlyMap<string, readonly string[]>;
  /** The uses of each value that holds a definition. */
  holderUses: ReadonlyMap<string, readonly ReferenceSite[]>;
  /** The symbols the unlinked references sit in. */
  unlinkedOwners: ReadonlyMap<string, Node>;
}

const listable = (refs: SymbolReferences): ReferenceSite[] => refs.sites.filter((s) => !isEntry(s)).slice(0, FULL_CAPS.sites * 2);

async function load(ctx: OneSymbolContext, found: readonly SymbolReferences[]): Promise<Loaded> {
  const { cg, reader } = ctx;
  const subclasses = new Set<string>();
  const holders = new Map<string, Node>();
  for (const refs of found) {
    const own = new Map<string, Node>();
    for (const { relation, owner } of listable(refs)) {
      if (!owner || owner.id === refs.def.id) continue;
      if ((relation === 'extends' || relation === 'implements') && refs.members.length > 0) subclasses.add(owner.id);
      // Some holders turn out to have no uses, so look at a few more than are shown.
      if (HOLDER_KINDS.has(owner.kind) && own.size < FULL_CAPS.holders * 2) own.set(owner.id, owner);
    }
    for (const [id, owner] of own) holders.set(id, owner);
  }
  const contained = await cg.getEdgesForNodesBatched([...subclasses], 'outgoing');
  const memberIds = new Map([...contained].map(([id, edges]) => [id, edges.filter((e) => e.kind === 'contains').map((e) => e.target)]));
  const [members, unlinkedOwners, holderRefs] = await Promise.all([
    cg.getNodesByIdsBatched([...new Set([...memberIds.values()].flat())]),
    cg.getNodesByIdsBatched([...new Set(found.flatMap((refs) => refs.unlinked.map((r) => r.fromNodeId)))]),
    holders.size > 0 ? collectReferenceSites(cg, [...holders.values()], reader) : [],
  ]);
  const holderUses = new Map((holderRefs ?? []).map((refs) =>
    [refs.def.id, refs.sites.filter((s) => !isEntry(s) && s.owner?.id !== refs.def.id)]));

  const files = new Set(found.flatMap((refs) => [
    refs.def.filePath, ...listable(refs).map((s) => s.filePath), ...refs.unlinked.flatMap((r) => r.filePath ?? []),
  ]));
  await reader.warm([...files]);
  const lines = new Map<string, readonly string[] | null>();
  for (const f of files) lines.set(f, await reader.lines(f));

  const owners = [...found.flatMap((refs) => refs.sites), ...[...holderUses.values()].flat()].flatMap((s) => s.owner ?? []);
  return {
    lines,
    isTest: await testCodeReading(cg, reader, owners),
    memberNames: new Map([...memberIds].map(([id, ids]) => [id, ids.flatMap((m) => members.get(m)?.name ?? [])])),
    holderUses,
    unlinkedOwners,
  };
}

/** The answer for the definitions `found`, within `ctx.maxChars`. */
export async function renderOneSymbolAnswer(ctx: OneSymbolContext, name: string, found: readonly SymbolReferences[]): Promise<string> {
  const loaded = await load(ctx, found);
  let caps = FULL_CAPS;
  let { bodyChars } = ctx;
  for (let attempt = 0; ; attempt++) {
    const text = compose(ctx, loaded, name, found, caps, bodyChars);
    if (text.length <= ctx.maxChars) return text;
    if (attempt >= 4) return cutAtLine(text, ctx.maxChars);
    caps = halve(caps);
    bodyChars = Math.floor(bodyChars * 0.7);
  }
}

function halve(c: Caps): Caps {
  const h = (n: number, min: number) => Math.max(min, Math.floor(n / 2));
  return {
    sites: h(c.sites, 5), testFiles: h(c.testFiles, 3), testOwners: h(c.testOwners, 10),
    unlinked: h(c.unlinked, 3), holders: h(c.holders, 1), holderSites: h(c.holderSites, 3),
    callees: h(c.callees, 4), members: h(c.members, 15),
  };
}

function cutAtLine(text: string, max: number): string {
  const cut = text.slice(0, max - 45);
  const end = cut.lastIndexOf('\n');
  return `${end > 0 ? cut.slice(0, end) : cut}\n… (cut to fit the answer's size limit)`;
}

function compose(ctx: OneSymbolContext, loaded: Loaded, name: string, found: readonly SymbolReferences[], caps: Caps, bodyChars: number): string {
  const out: string[] = [];
  const perDefBody = Math.floor(bodyChars / found.length);
  const perDefCaps = found.length === 1 ? caps : halve(caps);
  const blast = ctx.blastRadius
    ? [ctx.blastRadius.trimEnd(), '', '> These counts are unique callers and include files that only import it.', ''] : [];
  if (found.length > 1) {
    out.push(`**${found.length} definitions named \`${name}\`** — each with every place that depends on it.`, '', ...blast);
  }
  found.forEach((refs, i) => {
    if (i > 0) out.push('---', '');
    renderDefinition(ctx, loaded, refs, perDefCaps, perDefBody, found.length === 1 ? blast : [], out);
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function renderDefinition(ctx: OneSymbolContext, loaded: Loaded, refs: SymbolReferences, caps: Caps, bodyChars: number, blast: readonly string[], out: string[]): void {
  const { def } = refs;
  const isTestSite = (s: ReferenceSite): boolean => (s.owner ? loaded.isTest(s.owner) : isTestFile(s.filePath));
  const production = refs.sites.filter((s) => !isTestSite(s));
  // A test file's import of the name says nothing its uses don't.
  const tests = refs.sites.filter((s) => isTestSite(s) && !isEntry(s));
  const usageSites = production.filter((s) => !isEntry(s));
  const usageFiles = new Set(usageSites.map((s) => s.filePath));
  const unlinkedTotal = refs.unlinkedTotal ?? 0;
  const summary = usageSites.length > 0
    ? `${plural(usageSites.length, 'site')} in ${plural(usageFiles.size, 'file')} ${usageSites.length === 1 ? 'depends' : 'depend'} on it${tests.length > 0 ? `, plus ${plural(tests.length, 'site')} in tests` : ''}`
    : tests.length > 0
      ? `no references outside tests; ${plural(tests.length, 'site')} in tests`
      : unlinkedTotal > 0
        ? 'no reference the index could tie to it; same-named ones it could not tie to any definition are listed below'
        : 'nothing in the index refers to it';
  out.push(`**\`${displayName(def)}\`** (${def.kind.replace(/_/g, ' ')}) — defined at \`${def.filePath}:${def.startLine}\`; ${summary}.`, '', ...blast);

  const source = loaded.lines.get(def.filePath) ?? null;
  out.push(...(source ? definitionSource(ctx, refs, source, bodyChars, caps.members) : signatureOnly(def)), '');

  // Production sites, by relation.
  const listed = usageSites.slice(0, caps.sites);
  const memberNames = new Set(refs.members.map((m) => m.name));
  let holders = 0;
  for (const relation of ['extends', 'implements', 'overrides', 'instantiates', 'calls', 'uses'] as const) {
    const group = listed.filter((s) => s.relation === relation);
    if (group.length === 0) continue;
    const all = usageSites.filter((s) => s.relation === relation);
    out.push(`**${RELATION_TITLE[relation]}** (${plural(all.length, 'site')}, ${plural(new Set(all.map((s) => s.filePath)).size, 'file')})`);
    for (const site of group) {
      out.push(`- ${siteLine(ctx, loaded, site)}${redefinedNote(loaded, site, memberNames)}`);
      if (holders < caps.holders && site.owner && HOLDER_KINDS.has(site.owner.kind) && site.owner.id !== def.id) {
        const next = holderLine(loaded, site.owner, caps.holderSites, isTestSite);
        if (next) { out.push(`  - ${next}`); holders++; }
      }
    }
    out.push('');
  }
  if (usageSites.length > listed.length) {
    const rest = usageSites.slice(listed.length);
    const counts = new Map<string, number>();
    for (const s of rest) counts.set(s.filePath, (counts.get(s.filePath) ?? 0) + 1);
    out.push(`+${plural(rest.length, 'more site')} in ${plural(counts.size, 'file')}: ${[...counts].slice(0, MAX_REST_FILES).map(([f, n]) => `\`${f}\` (${n})`).join(', ')}${counts.size > MAX_REST_FILES ? ', …' : ''}`, '');
  }

  // Imports and re-exports: where the name enters a file. The uses are above.
  const entries = production.filter(isEntry);
  if (entries.length > 0) {
    const shown = entries.slice(0, caps.sites);
    out.push(`**Imported or re-exported in** ${shown.map((s) => at(s.filePath, s.line)).join(', ')}${entries.length > shown.length ? `, +${entries.length - shown.length} more` : ''}`, '');
  }

  if (tests.length > 0) renderTests(tests, caps, out);
  if (refs.unlinked.length > 0) renderUnlinked(ctx, loaded, refs, caps.unlinked, out);

  if (CALLABLE_KINDS.has(def.kind) && refs.callees.length > 0) {
    const shown = refs.callees.slice(0, caps.callees).map(({ node, edge }) => {
      const synth = ctx.synthNote(edge);
      return `\`${displayName(node)}\` (${at(node.filePath, node.startLine)})${synth ? ` [${synth}]` : ''}`;
    });
    out.push(`**Calls** ${shown.join(', ')}${refs.callees.length > shown.length ? `, +${refs.callees.length - shown.length} more` : ''}`, '');
  }

  // Say the list is whole only when it is, and that it saves a grep and a Read only
  // when the unlinked references were looked up and it holds the text.
  const total = usageSites.length + tests.length;
  if (total === 0 && unlinkedTotal === 0) {
    out.push(refs.unlinkedTotal === null
      ? `> The index links no reference to \`${def.name}\`. Ones it could not tie to a definition are not listed here.`
      : `> The index holds no reference to \`${def.name}\`. That does not prove it is unused.`, '');
  } else if (total > 0 && listed.length === usageSites.length) {
    const unlinkedPart = unlinkedTotal > 0 ? ', plus the same-named references it could not tie to a definition' : '';
    const advice = refs.unlinkedTotal === null ? ' Ones it could not tie to a definition are not listed here.'
      : source ? ` Treat this as the grep for the name and a Read of ${total === 1 ? 'the' : 'every'} site.` : '';
    out.push(total === 1
      ? `> This is the one place the index holds that refers to \`${def.name}\`, with its line${unlinkedPart}.${advice}`
      : `> These are all ${total} places the index holds that refer to \`${def.name}\`, each with its line${unlinkedPart}.${advice}`, '');
  }
}

/** Each test by name with its lines: "who calls X?" about a function only tests call is a list of them. */
function renderTests(tests: readonly ReferenceSite[], caps: Caps, out: string[]): void {
  const byFile = new Map<string, ReferenceSite[]>();
  for (const s of tests) byFile.set(s.filePath, [...(byFile.get(s.filePath) ?? []), s]);
  out.push(`**In tests** (${plural(tests.length, 'site')}, ${plural(byFile.size, 'file')})`);
  const lineList = (lines: readonly number[]): string =>
    `${lines.slice(0, MAX_LINES_PER_TEST).join(', ')}${lines.length > MAX_LINES_PER_TEST ? `, +${lines.length - MAX_LINES_PER_TEST} more` : ''}`;
  let named = 0;
  for (const [filePath, sites] of [...byFile].sort(([a], [b]) => byText(a, b)).slice(0, caps.testFiles)) {
    const byOwner = new Map<string, { owner: Node | null; lines: number[] }>();
    for (const s of [...sites].sort((a, b) => a.line - b.line)) {
      const entry = byOwner.get(s.owner?.id ?? '') ?? { owner: s.owner, lines: [] };
      if (s.line > 0) entry.lines.push(s.line);
      byOwner.set(s.owner?.id ?? '', entry);
    }
    const entries = [...byOwner.values()];
    const shown = entries.slice(0, Math.max(0, caps.testOwners - named));
    named += shown.length;
    const parts = shown
      .map((e) => (e.owner ? `\`${displayName(e.owner)}\`${e.lines.length > 0 ? ` (${lineList(e.lines)})` : ''}` : lineList(e.lines)))
      .filter(Boolean);
    if (entries.length > shown.length) parts.push(`+${entries.length - shown.length} more`);
    out.push(`- \`${filePath}\`${parts.length > 0 ? `: ${parts.join(', ')}` : ''}`);
  }
  if (byFile.size > caps.testFiles) out.push(`- +${plural(byFile.size - caps.testFiles, 'more file')}`);
  out.push('');
}

function renderUnlinked(ctx: OneSymbolContext, loaded: Loaded, { def, unlinked, unlinkedTotal, isMember }: SymbolReferences, cap: number, out: string[]): void {
  const total = unlinkedTotal ?? unlinked.length;
  out.push(`**Other \`${def.name}\` references the index could not tie to a definition** (${total})${isMember
    ? ' — called on a value whose type it could not work out (an interface, a parameter, another type), so each may or may not reach this one:'
    : ':'}`);
  const shown = unlinked.slice(0, cap);
  for (const r of shown) {
    const owner = loaded.unlinkedOwners.get(r.fromNodeId) ?? null;
    out.push(`- ${siteLine(ctx, loaded, { relation: 'uses', filePath: r.filePath ?? owner?.filePath ?? '', line: r.line, owner: owner?.kind === 'file' ? null : owner })}`);
  }
  if (total > shown.length) out.push(`- +${total - shown.length} more`);
  out.push('');
}

/** For a subclass or implementer: the members it defines that the definition also has. */
function redefinedNote(loaded: Loaded, { owner, relation }: ReferenceSite, memberNames: ReadonlySet<string>): string {
  if (!owner || (relation !== 'extends' && relation !== 'implements')) return '';
  const shared = [...new Set(loaded.memberNames.get(owner.id) ?? [])].filter((n) => memberNames.has(n));
  if (shared.length === 0) return '';
  return ` — also defines ${shared.slice(0, 10).map((n) => `\`${n}\``).join(', ')}${shared.length > 10 ? `, +${shared.length - 10} more` : ''}`;
}

/** `ModelAdmin._changeform_view` — `options.py:2070`: `if to_field and not …` */
function siteLine(ctx: OneSymbolContext, loaded: Loaded, site: ReferenceSite): string {
  const who = site.owner ? `\`${displayName(site.owner)}\` — ` : '';
  const text = site.line > 0 ? loaded.lines.get(site.filePath)?.[site.line - 1]?.trim() : undefined;
  const shown = text && text.length > MAX_SITE_TEXT ? `${text.slice(0, MAX_SITE_TEXT - 1)}…` : text;
  const synth = site.edge ? ctx.synthNote(site.edge) : null;
  return `${who}${at(site.filePath, site.line || site.owner?.startLine || 0)}${shown ? `: ${inlineCode(shown)}` : ''}${synth ? ` [${synth}]` : ''}`;
}

/** One more hop for a value that holds the definition (`var Query = queryBinding{}`): who uses that value. */
function holderLine(loaded: Loaded, holder: Node, cap: number, isTestSite: (s: ReferenceSite) => boolean): string | null {
  const uses = loaded.holderUses.get(holder.id) ?? [];
  if (uses.length === 0) return null;
  const production = uses.filter((s) => !isTestSite(s));
  const parts = production.slice(0, cap).map((s) => `${s.owner ? `\`${displayName(s.owner)}\` ` : ''}(${at(s.filePath, s.line)})`);
  const more = production.length > cap ? `, +${production.length - cap} more` : '';
  const inTests = uses.length - production.length;
  return `\`${holder.name}\` is used by ${parts.join(', ')}${more}${inTests > 0 ? `${parts.length > 0 ? '; ' : ''}${plural(inTests, 'site')} in tests` : ''}`;
}

/** What is known of a definition whose source is neither stored nor checked out here. */
function signatureOnly(def: Node): string[] {
  return [
    '**Symbols & Signatures**', '',
    '> No source is stored for this file and there is no local checkout, so this shows the indexed signature and locations only.', '',
    `- \`${def.name}\` (${def.kind.replace(/_/g, ' ')}) — ${def.filePath}:${def.startLine}-${def.endLine ?? def.startLine}${def.signature ? ` — ${inlineCode(def.signature)}` : ''}`,
  ];
}

/**
 * The definition's source: all of it when it fits `budget`. A short definition
 * (a constant, one line) brings two lines either side; a long function is cut,
 * naming the lines left out; a class too big for the budget shows its head and a
 * member list.
 */
function definitionSource(ctx: OneSymbolContext, { def, members }: SymbolReferences, lines: readonly string[], budget: number, maxMembers: number): string[] {
  const end = Math.min(def.endLine ?? def.startLine, lines.length);
  const start = Math.max(1, Math.min(def.startLine, end));
  const row = (ln: number): string => (ctx.lineNumbers ? `${ln}\t${lines[ln - 1] ?? ''}` : lines[ln - 1] ?? '');
  const block = (from: number, to: number, after: readonly string[] = [], inside = ''): string[] => {
    const rows: string[] = [];
    for (let ln = from; ln <= to; ln++) rows.push(row(ln));
    return [
      `**\`${def.filePath}\`** — \`${def.name}\`, line${end > start ? `s ${start}-${end}` : ` ${start}`}`, '',
      '```' + (def.language || ''), rows.join('\n') + inside, '```', ...after,
    ];
  };
  if (end - start <= 2) return block(Math.max(1, start - 2), Math.min(lines.length, end + 2));
  let size = 0;
  let to = start - 1;
  while (to < end && (size + row(to + 1).length + 1 <= budget || to < start)) size += row(++to).length + 1;
  if (to === end) return block(start, end);

  if (MEMBER_CONTAINER_KINDS.has(def.kind) && members.length > 0) {
    const headEnd = Math.max(start, Math.min(end, members[0]!.startLine - 1, start + 15));
    const rows = members.slice(0, maxMembers).map((m) =>
      `- \`${m.name}\` (${m.kind.replace(/_/g, ' ')}) :${m.startLine}${m.signature ? ` — ${inlineCode(m.signature.length > 140 ? `${m.signature.slice(0, 139)}…` : m.signature)}` : ''}`);
    if (members.length > maxMembers) rows.push(`- +${plural(members.length - maxMembers, 'more member')}`);
    return block(start, headEnd, ['', `**Members** (${members.length}) — the body is ${end - start + 1} lines; spannercg_explore \`${def.name}.<member>\` returns a member's source:`, ...rows]);
  }
  return block(start, to, [], `\n… lines ${to + 1}-${end} of \`${def.name}\` elided — Read \`${def.filePath}\` from line ${to + 1} for the rest`);
}
