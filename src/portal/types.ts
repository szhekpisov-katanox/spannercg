/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Status-portal data model.
 *
 * `PortalData` is the single JSON-serializable snapshot the portal renders —
 * produced by `collectPortalData` (the only Spanner-touching code) and
 * consumed by `renderPortal` (pure). The `dashboard` live server serves the
 * exact same shape over `GET /api/state.json`.
 *
 * The metric catalog below is organized by the QUESTION each field answers,
 * for two audiences: the platform team (fleet health, pipeline state) and the
 * end user / agent (is this graph fresh, and how much can I trust it).
 */

// ── Instance level (the fleet home) ─────────────────────────────────────────

import type { SpannerBackendKind } from '../db/connection-profile';

export interface InstanceSummary {
  backend: SpannerBackendKind;
  endpoint?: string | null;
  project: string | null;
  instance: string;
  registryDatabase: string;
  /** Enterprise / Standard / OMNI / unknown — the product requires Enterprise
   *  on Cloud or Spanner Omni locally; the portal surfaces it at a glance. */
  edition: string | null;
  processingUnits: number | null;
  /** Rollup across all repos (sum of each repo's stamped totals). */
  repoCount: number;
  totalNodes: number;
  totalEdges: number;
  totalFiles: number;
  totalIndexedBytes: number;
  /** Health tally driven by each repo's derived status. */
  reposByStatus: Record<RepoStatus, number>;
}

/** A repo's headline health, derived (see metrics.ts), not stored. */
export type RepoStatus =
  | 'indexing'     // a job is live (fresh heartbeat)
  | 'healthy'      // last job committed, graph present
  | 'stale'        // committed but old / behind (age or drift signal)
  | 'failed'       // last job ended FAILED
  | 'never'        // repo row exists, no completed index yet
  | 'wedged';      // active job but its heartbeat expired

// ── Repo level ──────────────────────────────────────────────────────────────

export interface RepoSummary {
  identity: RepoIdentity;
  freshness: RepoFreshness;
  scale: RepoScale;
  quality: RepoQuality;
  shape: RepoShape;
  scope: RepoScope;
  jobs: JobSummary[];
  status: RepoStatus;
}

/** What's in the corpus, and what was kept out — the "did we index the right
 *  thing" panel. The indexed tree is DERIVED from the file set; the exclude/
 *  include patterns are STAMPED from config at index time (new persistence:
 *  today the corpus policy is applied at scan and then forgotten, which is
 *  what made a dropped exclude silently double a corpus invisible). */
export interface RepoScope {
  /** Folded directory tree of indexed paths (see PathNode). Top of the tree; a
   *  fully-indexed subtree collapses to one node rather than listing files. */
  indexedTree: PathNode[];
  /** Effective `exclude` globs from spannercg.json (what the operator chose to
   *  keep out — test fixtures, vendored code, generated trees). */
  excludePatterns: string[];
  /** Effective `include` / `includeIgnored` overrides, if any. */
  includePatterns: string[];
  /** Built-in always-excluded dirs (node_modules, dist, .git, .spannercg …),
   *  surfaced so "why isn't X indexed" is answerable without reading source. */
  builtinExclusions: string[];
}

/** One node of the folded indexed-path tree. `fullyIndexed` means every file
 *  the scan saw under this path made it into the graph, so the UI can render
 *  it as a single recursive `path/**` row (`files` deep count) instead of
 *  expanding `children`. A partially-indexed node keeps its `children`. */
export interface PathNode {
  /** Directory path relative to repo root, e.g. `platform/core-impl`. */
  path: string;
  /** Indexed files at or under this node. */
  files: number;
  /** True → collapse as `path/**`; false → drill into `children`. */
  fullyIndexed: boolean;
  children?: PathNode[];
}

/** Who this repo is. */
export interface RepoIdentity {
  repoId: string;
  gitRemote: string | null;
  defaultBranch: string | null;
  graphDatabase: string;
  languages: string[];
  artifactPolicy: string;
  extractorVersion: string | null;
}

/** Can I trust this is current? */
export interface RepoFreshness {
  /** Short + full indexed commit sha (from the graph DB metadata). */
  headShaShort: string | null;
  headShaFull: string | null;
  /** Epoch ms of the last successful index, and a humanized age. */
  indexedAtMs: number | null;
  ageLabel: string | null;
  /** Graph schema version — drift across repos on one instance is a red flag. */
  schemaVersion: number | null;
  /** The live job's heartbeat age in seconds (null when idle). */
  activeHeartbeatAgeSec: number | null;
}

/** How big is it? */
export interface RepoScale {
  nodes: number;
  edges: number;
  files: number;
  indexedBytes: number;
  /** Approximate lines of code (see metrics — derived or stamped). */
  approxLoc: number | null;
  /** edges / nodes — graph density; a shape signal, not a size one. */
  edgesPerNode: number;
  filesByLanguage: Array<{ language: string; files: number }>;
}

/** How much can I trust the answers? — the accuracy story, the differentiator. */
export interface RepoQuality {
  /** Files carrying a SCIP document / indexable files. */
  scipCoveragePct: number | null;
  scipCoveredFiles: number | null;
  /** Edge provenance split — compiler-verified vs guessed. */
  edgesByProvenance: Array<{ provenance: 'scip' | 'tree-sitter' | 'heuristic' | string; count: number }>;
  /** scip edges / total edges — the headline "compiler-verified %". */
  compilerVerifiedPct: number | null;
  /** Resolved refs / all refs — graph completeness. */
  refResolutionPct: number | null;
  /** The known-gaps backlog (pending + failed references), by occurrence. */
  unresolvedRefs: number | null;
  /** Distinct names in that backlog — occurrences vs unique symbols. */
  unresolvedDistinct: number | null;
  /** Biggest contributors to that backlog (name → count), largest first —
   *  answers "why is unresolved so high" without leaving the portal. */
  topUnresolvedRefs: Array<{ name: string; count: number }>;
  /** Per-language verification badge: which langs got SCIP, which are heuristic. */
  languageCoverage: Array<{ language: string; verified: boolean }>;
}

/** What is the code shaped like? */
export interface RepoShape {
  nodesByKind: Array<{ kind: string; count: number }>;
  edgesByKind: Array<{ kind: string; count: number }>;
  /** The hub file (densest in-file edge concentration), if one dominates. */
  dominantFile: { path: string; edgeCount: number } | null;
}

/** One pipeline run. */
export interface JobSummary {
  jobId: string;
  kind: string;              // index | sync
  state: string;             // PENDING | PUSH_GRAPH | PUSH_REGISTRY | DONE | FAILED
  targetShaShort: string;
  createdAtMs: number;
  finishedAtMs: number | null;
  durationSec: number | null;
  heartbeatAgeSec: number | null;
  worker: string | null;
  artifactCarried: boolean;
  error: { stage: string | null; message: string | null } | null;
  /** State-transition timeline (only populated for the active/most-recent job). */
  timeline?: Array<{ toState: string; atMs: number; detail: string | null }>;
}

/** One end of a gRPC call. `line` is null when it is not known. */
export interface RpcPlace {
  file: string;
  line: number | null;
}

/** The gRPC methods that one repo (`caller`) calls and another implements. */
export interface RepoConnection {
  caller: string;
  implementer: string;
  /** Full counts, also when `methods` is cut short. */
  methodCount: number;
  serviceCount: number;
  methods: Array<{ service: string; method: string; callers: RpcPlace[]; handlers: RpcPlace[] }>;
}

export interface PortalData {
  instance: InstanceSummary;
  repos: RepoSummary[];
  /** Which repo calls which over gRPC. Absent: not requested. Null: the read
   *  failed or took too long. */
  connections?: RepoConnection[] | null;
  /** Epoch ms this snapshot was collected. */
  generatedAtMs: number;
}
