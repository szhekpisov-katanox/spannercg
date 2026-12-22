/**
 * The "Across repos (gRPC …)" section of explore, callers, callees and impact
 * (docs/design/cross-repo-grpc.md).
 *
 * Links are looked up at query time from the registry rows that the push wrote
 * (registry/grpc-links.ts). They are never graph edges: re-indexing one repo
 * would leave edges in the others stale. One hop only.
 */
import type CodeGraph from '../index';
import type { Node } from '../types';
import type { SymbolLookup } from '../registry/registry-store';
import { parseGrpcSymbol } from '../registry/grpc-links';
import { symbolHash } from '../registry/symbol-parser';
import { isTestFile } from '../search/query-utils';
import type { RepoRouter } from './repo-router';

/** Which far ends to list: callers of the shown handlers, or the
 *  implementations of the gRPC methods that the shown symbols call. */
export type GrpcSide = 'callers' | 'implementations';

const MAX_LINKS = 10;
const HEADING = '**Across repos (gRPC, matched by service and method name)**';
const NOT_CHECKED = '> Cross-repo gRPC links were not checked: the shared registry did not answer.';

/** A registry row for one end of a link. */
interface End {
  repoId: string;
  filePath: string;
  nodeId: string;
  symbolNorm: string;
  line: number | null;
}

interface Link {
  side: GrpcSide;
  /** Display name of the near end: a symbol, or its file when no single
   *  symbol matches the row. */
  near: string;
  isFile: boolean;
  rpc: string;
  far: End;
}

const defEnds = (l: SymbolLookup): End[] => l.defs.map((d) => ({ ...d, line: null }));
const callEnds = (l: SymbolLookup): End[] =>
  l.refs.filter((r) => r.edgeKind === 'calls').map((r) => ({ ...r, line: r.firstLine }));

const displayName = (n: Node): string => n.qualifiedName.split('::').slice(-2).join('.');
const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);
const compare = (a: string | number, b: string | number): number => (a < b ? -1 : a > b ? 1 : 0);

export async function renderGrpcSection(opts: {
  cg: CodeGraph;
  repoId: string;
  router: RepoRouter;
  /** The symbols that the answer shows. */
  shown: Node[];
  sides: GrpcSide[];
  /** Say that the list stops at direct callers. */
  impact: boolean;
}): Promise<string> {
  const { cg, repoId, router, shown, sides, impact } = opts;
  if (shown.length === 0) return '';

  let links: Link[];
  try {
    links = await findLinks(cg, repoId, router, shown, sides);
  } catch {
    return NOT_CHECKED;
  }
  if (links.length === 0) return '';

  const byPlace = (a: Link, b: Link): number =>
    compare(a.far.repoId, b.far.repoId) || compare(a.far.filePath, b.far.filePath)
    || compare(a.far.line ?? 0, b.far.line ?? 0) || compare(a.rpc, b.rpc) || compare(a.near, b.near);
  const testRank = (l: Link): number => (isTestFile(l.far.filePath) ? 1 : 0);
  links.sort((a, b) => testRank(a) - testRank(b) || byPlace(a, b));
  const listed = links.slice(0, MAX_LINKS);

  const names = await nameFarEnds(cg, repoId, router, listed);
  listed.sort((a, b) => testRank(a) - testRank(b) || byPlace(a, b)); // handler lines are known now

  const groups = new Map<string, string[]>();
  for (const l of listed) {
    const head = `- \`${l.near}\` ${l.side === 'callers' ? 'implements' : 'calls'} \`${l.rpc}\``
      + (l.isFile ? ' (matched to the file, not to one function)' : '');
    const name = names.get(l.far);
    const items = groups.get(head) ?? [];
    items.push(
      `  - ${l.side === 'callers' ? 'called' : 'implemented'} by ${l.far.repoId}${name ? ` — \`${name}\`` : ''}`
      + ` — ${l.far.filePath}${l.far.line ? `:${l.far.line}` : ''}`
    );
    groups.set(head, items);
  }

  const lines = [HEADING];
  for (const [head, items] of groups) lines.push(head, ...items);
  if (links.length > listed.length) lines.push(`- ... and ${links.length - listed.length} more`);
  if (impact) {
    const next = [...new Set(listed.map((l) => l.far.repoId))].filter((r) => r !== repoId);
    lines.push('> Direct callers only.'
      + (next.length > 0 ? ` To go further, run spannercg_impact on a caller with \`repo\`: ${next.join(', ')}.` : ''));
  }
  return lines.join('\n');
}

/** Match the gRPC rows of the shown files to the shown symbols, then look up
 *  the other end of each. Throws when the registry does not answer. */
async function findLinks(
  cg: CodeGraph, repoId: string, router: RepoRouter, shown: Node[], sides: GrpcSide[]
): Promise<Link[]> {
  const rows = await router.grpcRows(repoId, [...new Set(shown.map((n) => n.filePath))].sort());
  const shownById = new Map(shown.map((n) => [n.id, n]));
  const nodesByFile = new Map<string, Promise<Node[]>>();
  const nodesIn = (file: string): Promise<Node[]> => {
    let nodes = nodesByFile.get(file);
    if (!nodes) nodesByFile.set(file, (nodes = cg.getNodesInFile(file)));
    return nodes;
  };

  const near: Array<{ side: GrpcSide; row: End; node: Node | null }> = [];
  if (sides.includes('callers')) {
    for (const row of defEnds(rows)) {
      let node = shownById.get(row.nodeId);
      if (!node) {
        const nodes = await nodesIn(row.filePath);
        if (nodes.some((n) => n.id === row.nodeId)) continue; // a symbol that is not shown
        // An edit above the handler changed its id: match it by name instead.
        const method = lowerFirst(parseGrpcSymbol(row.symbolNorm)?.method ?? '');
        const named = nodes.filter((n) => (n.kind === 'method' || n.kind === 'function') && lowerFirst(n.name) === method);
        if (named.length === 1) {
          node = shownById.get(named[0]!.id);
          if (!node) continue;
        }
      }
      near.push({ side: 'callers', row, node: node ?? null });
    }
  }
  if (sides.includes('implementations')) {
    for (const ref of rows.refs) {
      if (ref.edgeKind !== 'calls') continue;
      const node = shownById.get(ref.nodeId) ?? null;
      // The row names only the first caller in the file. With one call, that
      // is the caller; with more, a shown symbol may be another one.
      if (!node && ref.occCount === 1 && (await nodesIn(ref.filePath)).some((n) => n.id === ref.nodeId)) continue;
      near.push({ side: 'implementations', row: { ...ref, line: ref.firstLine }, node });
    }
  }

  const found = await Promise.all(near.map(async ({ side, row, node }): Promise<Link[]> => {
    const rpc = parseGrpcSymbol(row.symbolNorm);
    if (!rpc) return [];
    const both = await router.lookupSymbol(symbolHash(row.symbolNorm));
    return (side === 'callers' ? callEnds(both) : defEnds(both))
      .filter((far) => !(far.repoId === repoId && far.filePath === row.filePath && far.nodeId === row.nodeId))
      .map((far) => ({
        side, far, rpc: `${rpc.service}/${rpc.method}`,
        near: node ? displayName(node) : row.filePath, isFile: !node,
      }));
  }));
  return found.flat();
}

/** Name each far end from its own graph, and fill in a handler's line. A far
 *  end whose graph cannot be read keeps only its file. */
async function nameFarEnds(
  cg: CodeGraph, repoId: string, router: RepoRouter, links: Link[]
): Promise<Map<End, string>> {
  const names = new Map<End, string>();
  await Promise.all([...new Set(links.map((l) => l.far.repoId))].map(async (id) => {
    const ends = links.map((l) => l.far).filter((e) => e.repoId === id);
    try {
      const nodeIds = [...new Set(ends.map((e) => e.nodeId))];
      const nodes = id === repoId
        ? await cg.getNodesByIdsBatched(nodeIds)
        : await router.readForLink(id, (graph) => graph.getNodesByIdsBatched(nodeIds));
      for (const e of ends) {
        const node = nodes.get(e.nodeId);
        if (!node) continue;
        names.set(e, displayName(node));
        e.line ??= node.startLine;
      }
    } catch { /* keep the file */ }
  }));
  return names;
}
