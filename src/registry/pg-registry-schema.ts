/**
 * PostgreSQL DDL for the registry schema (`codegraph-registry`, pg-fork):
 * the counterpart of schema.registry.sql, kept as a TS constant so the
 * upstream copy-assets script stays untouched.
 *
 * Mapping from Spanner:
 *   - INTERLEAVE … ON DELETE CASCADE → composite FOREIGN KEY … ON DELETE
 *     CASCADE, DEFERRABLE INITIALLY DEFERRED. Spanner checks the parent row
 *     at commit, and a deferred FK checks at commit too, so a transaction
 *     may write parent and child in any order, as on Spanner.
 *   - TIMESTAMP OPTIONS (allow_commit_timestamp) → timestamptz. The commit
 *     timestamp placeholder is resolved by the transaction shim
 *     (pg-registry-txn.ts).
 *   - ROW DELETION POLICY (90 days on index_jobs) → an explicit prune in
 *     PgRegistryStore.ensureRepo.
 *   - BYTES(32) → bytea; ARRAY<STRING> → text[].
 *   - The STORING clauses on the global symbol indexes are plain indexes.
 *
 * PG_REGISTRY_KEYS is the per-table primary key map the transaction shim
 * uses for update/upsert/deleteRows. It must match the PRIMARY KEYs below
 * (asserted by __tests__/registry-ledger-pg.test.ts).
 */

export const PG_REGISTRY_KEYS: Readonly<Record<string, readonly string[]>> = {
  repos: ['repo_id'],
  registry_files: ['repo_id', 'file_path'],
  symbol_defs: ['repo_id', 'file_path', 'symbol_hash'],
  symbol_refs: ['repo_id', 'file_path', 'symbol_hash', 'edge_kind'],
  index_jobs: ['repo_id', 'job_id'],
  job_planned_files: ['repo_id', 'job_id', 'seq'],
  job_events: ['repo_id', 'job_id', 'seq'],
};

export const PG_REGISTRY_DDL: readonly string[] = [
  `CREATE TABLE repos (
    repo_id text COLLATE "C" PRIMARY KEY,
    git_remote text,
    default_branch text,
    graph_database text NOT NULL,
    languages text[],
    head_sha text,
    extractor_version text,
    artifact_policy text NOT NULL DEFAULT 'optional',
    writer_epoch bigint NOT NULL,
    active_job_id text,
    updated_at timestamptz NOT NULL
  )`,
  `CREATE TABLE registry_files (
    repo_id text COLLATE "C" NOT NULL,
    file_path text COLLATE "C" NOT NULL,
    fingerprint text NOT NULL,
    PRIMARY KEY (repo_id, file_path),
    FOREIGN KEY (repo_id) REFERENCES repos (repo_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
  )`,
  `CREATE TABLE symbol_defs (
    repo_id text COLLATE "C" NOT NULL,
    file_path text COLLATE "C" NOT NULL,
    symbol_hash bytea NOT NULL,
    symbol_norm text NOT NULL,
    symbol_full text NOT NULL,
    node_id text NOT NULL,
    kind text,
    PRIMARY KEY (repo_id, file_path, symbol_hash),
    FOREIGN KEY (repo_id) REFERENCES repos (repo_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
  )`,
  'CREATE INDEX defs_by_symbol ON symbol_defs (symbol_hash)',
  `CREATE TABLE symbol_refs (
    repo_id text COLLATE "C" NOT NULL,
    file_path text COLLATE "C" NOT NULL,
    symbol_hash bytea NOT NULL,
    edge_kind text COLLATE "C" NOT NULL,
    symbol_norm text NOT NULL,
    version_ref text,
    node_id text NOT NULL,
    occ_count bigint NOT NULL,
    first_line bigint,
    PRIMARY KEY (repo_id, file_path, symbol_hash, edge_kind),
    FOREIGN KEY (repo_id) REFERENCES repos (repo_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
  )`,
  'CREATE INDEX refs_by_symbol ON symbol_refs (symbol_hash)',
  `CREATE TABLE index_jobs (
    repo_id text COLLATE "C" NOT NULL,
    job_id text COLLATE "C" NOT NULL,
    epoch bigint NOT NULL,
    kind text NOT NULL,
    target_sha text NOT NULL,
    corpus_hash text,
    state text NOT NULL,
    stage_detail text,
    artifact_uri text,
    error_stage text,
    error_message text,
    log_uri text,
    worker text,
    heartbeat_at timestamptz,
    created_at timestamptz NOT NULL,
    finished_at timestamptz,
    PRIMARY KEY (repo_id, job_id),
    FOREIGN KEY (repo_id) REFERENCES repos (repo_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
  )`,
  'CREATE INDEX index_jobs_by_created ON index_jobs (repo_id, created_at)',
  `CREATE TABLE job_planned_files (
    repo_id text COLLATE "C" NOT NULL,
    job_id text COLLATE "C" NOT NULL,
    seq bigint NOT NULL,
    file_path text NOT NULL,
    PRIMARY KEY (repo_id, job_id, seq),
    FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs (repo_id, job_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
  )`,
  `CREATE TABLE job_events (
    repo_id text COLLATE "C" NOT NULL,
    job_id text COLLATE "C" NOT NULL,
    seq bigint NOT NULL,
    at_time timestamptz NOT NULL,
    from_state text,
    to_state text NOT NULL,
    detail text,
    PRIMARY KEY (repo_id, job_id, seq),
    FOREIGN KEY (repo_id, job_id) REFERENCES index_jobs (repo_id, job_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
  )`,
];
