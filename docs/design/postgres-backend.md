# Design: the PostgreSQL backend fork

User-facing guide: [docs/postgres.md](../postgres.md).

## Goal and constraints

Full parity with the Spanner backends: graph store, catalog, setup, index, sync, repos, drop-repo, dashboard and MCP. The fork also has to stay cheap to rebase onto upstream. That second constraint shapes the design:

1. **New code lives only in new `pg-*` files:**
   - `src/db/pg-*.ts`, `src/registry/pg-*.ts`, `src/setup/pg-*.ts`
   - `__tests__/*-pg.test.ts`, `__tests__/pg-*.test.ts`
   - these docs and `.github/workflows/postgres.yml`
2. **Upstream files change only through hooks.** A hook is a line marked `// pg-fork:`. Most hooks are one line at the top of a function: return early for `postgres`, fall through otherwise. A few are in-place one-line widenings (`=== 'omni'` → `=== 'omni' || … === 'postgres'`). No upstream renames, no refactors.
3. **Shared edits.** Upstream tests get one line (the `.endpoint` guard allowlist). Beyond that, the only shared files touched are `package.json` and the lockfile, which add the `pg` dependency.
4. **`__tests__/pg-architecture-guards.test.ts` enforces the rules:**
   - only `src/db/pg-client.ts` loads `pg`;
   - no `src` file reads the `SPANNERCG_PG_URL` test gate;
   - every line of an upstream file that mentions postgres carries the `// pg-fork:` marker.

## Architecture

| Spanner concept | Postgres mapping | Where |
|---|---|---|
| instance | one PostgreSQL database (from the URL) | `pg-profile.ts` |
| database | schema with the same quoted id; `search_path` set per pool | `pg-client.ts` (`createPgPool`) |
| `CREATE DATABASE` + DDL | one transaction: `CREATE SCHEMA` + tables + version row | `PgStore.create`, `PgRegistryStore.create` |
| `DropDatabase` | `DROP SCHEMA … CASCADE` | `dropDatabase()` |
| gRPC codes | SQLSTATE → code: 3F000/42P01→5, 42P06/42P07/23505→6, 40001/40P01→10, 57014 and the client-side read timeout→4, 28xxx→16, 42501→7, connection→14 | `pgErrorToGrpcCode` |
| `STRING` keys, byte ordering | `text COLLATE "C"` | `pg-schema.ts`, `pg-registry-schema.ts` |
| `TIMESTAMP` | `timestamptz`; parsed back to Spanner's ISO-`Z` string | `pgTimestampToIso` |
| `INT64` | `bigint`; parsed to `Number` like the Spanner client's `json` mode | type parsers |
| `BYTES` | `bytea` (Buffer) | registry |
| interleaving + `ON DELETE CASCADE` | FK `ON DELETE CASCADE`, `DEFERRABLE INITIALLY DEFERRED` (checked at commit, like Spanner) | schemas |
| BatchWrite mutation groups | one transaction per slab (graph) / per ≤20k-row batch of files (registry) | `PgStore.storeFileBundles`, `pushFileBundles` |
| GQL graph walks | recursive CTEs (flow witnesses, closure), joins (neighbourhood, synth edges, impl counts) | `PgStore.gql*` |
| read-write transactions | SERIALIZABLE + whole-callback retry | `pg-registry-txn.ts` |
| commit timestamps | one `clock_timestamp()` per commit, bound to every `spanner.commit_timestamp()` | same |
| row-deletion policy (90 d on `index_jobs`) | explicit prune in `ensureRepo` | `pg-registry-store.ts` |
| metadata CAS (read lock on absent row) | advisory xact lock on `schema/key` + `FOR UPDATE` | `PgStore.lockMetadataKey` |
| full-text search | the in-memory `SearchShim` only; fails loudly when absent | `PgStore.requireShim` |

### Typing

`PgStore implements PublicShape<SpannerStore>` and `PgRegistryStore implements PublicShape<RegistryStore>`. An upstream change to either public surface therefore fails to compile in the fork instead of drifting. The hooks return these objects through **one cast each** (`openPgStore`/`createPgStore`, `openPgRegistryStore`/…).

`pg` is lazy-required and described by structural types, so the fork needs no `@types/pg`.

### The job ledger runs unchanged

`JobLedger` and `HeartbeatRunner` are upstream code. They drive a `SpannerRwTransaction`, and `pg-registry-txn.ts` implements that interface with Spanner semantics:
- writes are buffered and applied in `commit()`;
- `insert` duplicate → code 6; `update` of a missing row → code 5;
- `upsert` writes only the given columns;
- `end()` without commit rolls back.

`txn.run()` takes GoogleSQL text, which the shim looks up in a **statement map**, after whitespace normalization, to get the hand-written Postgres version. Unknown text throws.

`registry-ledger-pg.test.ts` has an **ungated drift test**:
- it extracts every `sql:` literal from `job-ledger.ts` and fails `npm test` if one is unmapped, stale, or binds different parameters;
- it checks that the shim's primary-key map matches the DDL.

## Hook inventory

There are 47 marked lines in `src`, plus 1 in `__tests__/architecture-guards.test.ts`. `grep -rn 'pg-fork:' src | grep -v '/pg-'` must list exactly these:

| File | Lines | What |
|---|---|---|
| `src/db/connection-profile.ts` | 8 | `import * as pgProfile`; `'postgres'` in `SpannerBackendKind`; `PgConnectionProfile` union arm; top-of-function hooks in `resolveConnectionProfile`, `toConnectionProfile`, `fromConnectionProfile`, `formatSpannerBackendLabel`, `parsePushWorkerProfile` |
| `src/setup/global-config.ts` | 4 | import; `readGlobalConfig` keeps `backend: 'postgres'`; `writeConnectionProfile` writes `{backend, endpoint}` and drops project/instance; `resolveGlobalDefault` accepts env `postgres` |
| `src/db/spanner-store.ts` | 3 | import; `SpannerStore.open` / `create` → `PgStore` |
| `src/registry/registry-store.ts` | 4 | import; `RegistryStore.open` / `create` / `openOrCreate` → `PgRegistryStore` |
| `src/db/spanner-preflight.ts` | 3 | import; `authErrorHint` and `classifySpannerError` give Postgres advice (never gcloud/Omni) |
| `src/bin/codegraph.ts` | 6 | `--backend` option text; new `--url` option; `setup --backend postgres` dispatch; wizard menu entry and its dispatch; `index` bind prompt omits the meaningless `project default` |
| `src/portal/collect.ts` | 8 | postgres renders like omni (endpoint label, no project) but keeps `backend: 'postgres'` and never gets edition `OMNI` (two functions × three lines); import and use of `pgLimitSampling`, which bounds connections while sampling repos |
| `src/portal/connections.ts` | 2 | import and use of `pgLimitSampling`, which bounds connections while reading handler lines (a fork file, not an upstream one) |
| `src/setup/omni.ts` | 1 | switching to omni ignores the saved `postgres://` endpoint |
| `src/portal/text-status.ts` | 3 | label as omni; the repo card's location line reads `PostgreSQL:`, not `Spanner instance:` |
| `src/portal/render.ts` | 2 | label as omni; the footer says "served from PostgreSQL" (an HTML comment carries the marker) |
| `src/mcp/repo-router.ts` | 3 | label as omni; no stale repo-list cache on outage, as on omni |
| `__tests__/architecture-guards.test.ts` | 1 | `pg-*` files are allowed to read `.endpoint` |

### Audited and deliberately not hooked

- **`spanner-client.ts`:** the omni branches (health watch, emulator wiring) are unreachable for postgres, because the factory hooks return before any Spanner client is built. `preflightSpanner` has no `src` callers.
- **`drop-repo` CLI:** the zombie-burn `createGraph` is gated on `profile.backend === 'omni'`, so postgres skips it. That is right, because `DROP SCHEMA` is durable.
- **`setup/omni.ts` `validateSetupFlags`:** it would reject `--backend postgres`, but the setup hook runs first.
- **`wizard.ts` / `engineer.ts`:** the "switch from Omni?" confirmations do not fire when the current config is postgres. Running the Cloud flows simply switches the config, and `writeGlobalConfig` drops the postgres endpoint. `engineer.probeRemedy` is only reached on the Cloud connect flow.
- **`spanner-config.ts` and `attach-resolver.ts`:** these reach postgres through `resolveConnectionProfile` / `fromConnectionProfile`, which are hooked.

### Error messages carry their own advice

Several upstream callers print only `err.message`, framed as an outage: `repos`, cross-repo `explore`, and `sync`. So `asPgBackendError` puts the fix in the message itself:
- a missing or wrong password says to set `PGPASSWORD` or `~/.pgpass`;
- an unreachable server asks whether PostgreSQL is running.

Node's dual-stack connect to `localhost` throws an `AggregateError` with an empty message. The wrapper uses its members' messages instead.

Separately, `status` reports a `SpannerConfigError` (such as the stale-env guard) as an unhandled rejection. That is upstream behaviour: an invalid Cloud/Omni env config does the same, and exits 0. It is left alone.

### One upstream test, kept green by wording

`connection-profile.test.ts` ("rejects unknown backend in config.json") uses `{backend:'postgres', instance:'i1'}` as its example of an unknown backend and expects `/Invalid backend "postgres"/`. In the fork that block is not unknown but invalid: postgres has a fixed instance and needs an endpoint.

The fork reports any invalid postgres file block as `Invalid backend "postgres" configuration in <path>: <reason>`. That message is accurate, and it keeps the test green without editing it.

If upstream changes that test, the expectation goes back to the plan's rule: the one allowed upstream test edit is the guard line, so raise it before editing more.

## Syncing with upstream

1. `git fetch upstream && git rebase upstream/main`. Hook lines are single-line and at function tops, so conflicts are rare and local.
2. `npx tsc --noEmit -p .`. A `PublicShape` error means upstream changed `SpannerStore`'s or `RegistryStore`'s public API: implement the new member in `PgStore` / `PgRegistryStore`.
3. `npx vitest run __tests__/registry-ledger-pg.test.ts __tests__/pg-architecture-guards.test.ts __tests__/connection-profile-pg.test.ts`. These need no database.
   - A drift failure lists the changed ledger SQL: translate it in `PG_LEDGER_STATEMENTS`.
   - An unmarked-postgres failure points at a hook that lost its marker.
4. Re-audit new `=== 'omni'` / `isOmniConfig` sites upstream added:
   ```sh
   git diff ORIG_HEAD..HEAD -- src | grep -n "isOmniConfig\|'omni'"
   ```
   Decide for each one whether postgres should behave like omni, then hook it and add it to the table above.
5. Run the full journey against `postgres:16` (see docs/postgres.md), then `npm test`.
6. Check that the counts still match:
   ```sh
   grep -rn 'pg-fork:' src | grep -v '/pg-' | wc -l     # the inventory total (47)
   git diff --stat upstream/main -- $(git diff --name-only upstream/main -- src | grep -v '/pg-')
   ```
   The diff should be about 150 changed lines or fewer.

## Deviations from the original plan

- **No `@types/pg`.** The driver is described by minimal structural types in `pg-client.ts`, so the commits before the `package.json` change compile on their own.
- **DDL as TS constants, not `.sql` files.** `pg-schema.ts` and `pg-registry-schema.ts` hold the DDL, so the upstream `copy-assets` script stays untouched.
- **Plan commits 1 and 2 are merged.** `PublicShape<SpannerStore>` only compiles once the full surface exists.
- **Not every walk is recursive.** `gqlSynthEdges`, `gqlHeuristicTouchIds` and the neighbourhood queries are plain joins; their GQL texts are fixed-length patterns. Flow witnesses and directed closure are recursive CTEs.
- **A `--url` option.** `setup` gains `--url`; `--endpoint postgres://…` is accepted too.
- **The `require` sslmode verifies.** `require` means verify-full (see docs/postgres.md).
