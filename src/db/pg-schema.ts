/**
 * PostgreSQL DDL for one SpannerCG project graph (pg-fork). This is the
 * counterpart of schema.spanner.sql. It is kept as a TS constant, not a .sql
 * asset, so the upstream `copy-assets` build script stays untouched.
 *
 * The statements are applied inside the project's own schema (search_path),
 * all in one transaction together with `CREATE SCHEMA`, so a half-built
 * schema never exists (see PgStore.create).
 *
 * Mapping from the Spanner schema:
 *   - INTERLEAVE … ON DELETE CASCADE → FOREIGN KEY … ON DELETE CASCADE
 *     (edges → nodes on the source id, file_contents → files). Like Spanner,
 *     a child row needs its parent at insert, so the write path keeps the
 *     same stage order.
 *   - The NOT ENFORCED target FK is dropped (informational only).
 *   - Stored generated columns stay stored generated columns.
 *   - TOKENLIST / SEARCH INDEX are dropped: search is served by the
 *     client-side SearchShim only.
 *   - The property graph is dropped. The gql* walks are recursive CTEs.
 *   - Every text column used in a key or an ORDER BY is COLLATE "C", so
 *     ordering is byte order exactly as on Spanner (and in
 *     compareEdgesCanonical), whatever the database locale.
 */

export const PG_GRAPH_SCHEMA_VERSION = 1;

export const PG_GRAPH_DDL: readonly string[] = [
  `CREATE TABLE schema_versions (
    version bigint PRIMARY KEY,
    applied_at bigint NOT NULL,
    description text
  )`,
  `CREATE TABLE files (
    path text COLLATE "C" PRIMARY KEY,
    content_hash text NOT NULL,
    scip_doc_hash text,
    extractor_version text,
    language text COLLATE "C" NOT NULL,
    size bigint NOT NULL,
    modified_at bigint NOT NULL,
    indexed_at bigint NOT NULL,
    node_count bigint,
    errors text
  )`,
  `CREATE TABLE file_contents (
    path text COLLATE "C" PRIMARY KEY REFERENCES files (path) ON DELETE CASCADE,
    content text,
    content_hash text NOT NULL
  )`,
  `CREATE TABLE nodes (
    id text COLLATE "C" PRIMARY KEY,
    kind text COLLATE "C" NOT NULL,
    name text COLLATE "C" NOT NULL,
    name_lower text COLLATE "C" GENERATED ALWAYS AS (lower(name COLLATE "default")) STORED,
    qualified_name text COLLATE "C" NOT NULL,
    file_path text COLLATE "C" NOT NULL,
    language text COLLATE "C" NOT NULL,
    start_line bigint NOT NULL,
    end_line bigint NOT NULL,
    start_column bigint NOT NULL,
    end_column bigint NOT NULL,
    docstring text,
    signature text,
    visibility text,
    is_exported boolean,
    is_async boolean,
    is_static boolean,
    is_abstract boolean,
    decorators text,
    type_parameters text,
    return_type text,
    file_seq bigint NOT NULL,
    updated_at bigint NOT NULL
  )`,
  `CREATE TABLE edges (
    id text COLLATE "C" NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
    target text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    line_key bigint NOT NULL,
    col_key bigint NOT NULL,
    line bigint,
    col bigint,
    provenance text COLLATE "C",
    metadata text,
    source_file_path text COLLATE "C" NOT NULL,
    PRIMARY KEY (id, target, kind, line_key, col_key)
  )`,
  `CREATE TABLE unresolved_refs (
    ref_id text COLLATE "C" PRIMARY KEY,
    seq bigint NOT NULL,
    from_node_id text COLLATE "C" NOT NULL,
    reference_name text COLLATE "C" NOT NULL,
    reference_kind text NOT NULL,
    line bigint NOT NULL,
    col bigint NOT NULL,
    candidates text,
    file_path text COLLATE "C" NOT NULL,
    language text NOT NULL,
    status text NOT NULL,
    name_tail text COLLATE "C" NOT NULL,
    failed_tail text COLLATE "C" GENERATED ALWAYS AS (CASE WHEN status = 'failed' THEN name_tail END) STORED
  )`,
  `CREATE TABLE name_segment_vocab (
    segment text COLLATE "C" NOT NULL,
    name text COLLATE "C" NOT NULL,
    PRIMARY KEY (segment, name)
  )`,
  `CREATE TABLE project_metadata (
    key text COLLATE "C" PRIMARY KEY,
    value text NOT NULL,
    updated_at bigint NOT NULL
  )`,
  // The same reduced secondary-index set as schema.spanner.sql. The edge
  // target index carries the rest of the key so incoming-edge reads are
  // index-ordered.
  'CREATE INDEX idx_nodes_name ON nodes (name)',
  // Hash, not btree: qualified names are clamped at 4000 bytes, past btree's
  // ~2.7KB entry limit, and they are only ever compared for equality.
  'CREATE INDEX idx_nodes_qualified_name ON nodes USING hash (qualified_name)',
  'CREATE INDEX idx_nodes_file_line ON nodes (file_path, start_line)',
  'CREATE INDEX idx_nodes_lower_name ON nodes (name_lower)',
  'CREATE INDEX idx_edges_target_kind ON edges (target, kind)',
  'CREATE INDEX idx_unresolved_file_path ON unresolved_refs (file_path)',
  // No Spanner counterpart: Spanner reads pending refs in PK-adjacent order.
  // Postgres needs this to keep getUnresolvedRefs paging off a sort.
  'CREATE INDEX idx_unresolved_status_seq ON unresolved_refs (status, seq, ref_id)',
];
