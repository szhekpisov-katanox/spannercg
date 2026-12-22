# PostgreSQL backend

This fork adds a third backend, `postgres`, next to Google Cloud Spanner (`cloud`) and local Spanner Omni (`omni`). Everything works on it:
- indexing and sync
- the shared catalog (registry) and the job ledger
- `status`, `repos` and the dashboard
- MCP serving
- `drop-repo`

It needs PostgreSQL 14 or newer. CI tests it against PostgreSQL 16.

## Set up

```sh
# Local throwaway server:
docker run -d --name spannercg-pg -p 5432:5432 -e POSTGRES_PASSWORD=dev postgres:16

export PGPASSWORD=dev   # or a ~/.pgpass line, see below
spannercg setup --backend postgres --url postgres://postgres@localhost:5432/postgres
```

`spannercg setup` with no flags also offers **Use PostgreSQL** in its first menu.

Setup checks the URL, connects, and creates the catalog schema (`codegraph-registry`, or `--registry-db <name>`). It then writes this to `~/.config/spannercg/config.json`:

```json
{ "backend": "postgres", "endpoint": "postgres://postgres@localhost:5432/postgres", "registryDatabase": "codegraph-registry" }
```

Re-running setup with no `--url` re-checks the saved profile. `--reconfigure` asks again.

After setup, everything else works as on the other backends:
- `spannercg index`, `sync`, `status`, `status --dashboard`, `repos`, `drop-repo`
- the MCP server

## The URL, and where the password goes

```
postgres://[user@]host[:port]/database[?sslmode=…&sslrootcert=…]
```

**The URL must not contain a password.** Setup and every other command reject `postgres://user:secret@…` and `?password=…`. The error doesn't echo the value, and it suggests clearing your shell history.

The password comes only from the usual libpq places:
- `PGPASSWORD` in the environment.
- `~/.pgpass`, or the file named by `PGPASSFILE`. Lines are `host:port:database:user:password`, with `*` wildcards. As with libpq, the file must be `chmod 0600` or stricter, or it is ignored with a warning.

So the password never lands in `config.json`, CLI output, the dashboard, or the profile handed to push workers. Push workers inherit the environment, so `PGPASSWORD` reaches them the ordinary way.

The only query parameters allowed are `sslmode` and `sslrootcert`. The database name is required.

### TLS (`sslmode`)

| `sslmode`       | Loopback host (`localhost`, `127.x`, `::1`) | Other hosts |
|-----------------|---------------------------------------------|-------------|
| *(omitted)*     | `disable`                                   | `verify-full` |
| `disable`       | plain TCP                                   | **rejected** |
| `require`       | TLS, certificate **and** hostname verified  | same |
| `verify-ca`     | TLS, certificate **and** hostname verified  | same |
| `verify-full`   | TLS, certificate **and** hostname verified  | same |

`require` here is **stricter than libpq**. libpq's `require` encrypts without checking the certificate, which a man in the middle can defeat. This backend always verifies. The `pg` driver made the same choice in its recent versions.

With a private CA, point `sslrootcert=/path/to/ca.pem` at it. Setup saves a relative path as an absolute one. Without one, the system trust store is used.

## Environment variables

Environment variables reuse the existing `SPANNERCG_SPANNER_*` names:

| Variable | Meaning |
|---|---|
| `SPANNERCG_SPANNER_BACKEND=postgres` | select the backend from the environment (all-from-env, as for omni) |
| `SPANNERCG_SPANNER_ENDPOINT=postgres://…` | the URL (same rules as above) |
| `SPANNERCG_REGISTRY_DATABASE` | catalog schema name (default `codegraph-registry`) |
| `SPANNERCG_SPANNER_DATABASE` | with the two above: pin one graph schema (CI/test mode) |
| `SPANNERCG_PG_POOL_MAX` | connections per open database (default 8, max 64) |
| `SPANNERCG_PG_CONNECT_TIMEOUT_MS` | connect timeout (default 10000) |
| `SPANNERCG_PG_STATEMENT_TIMEOUT_MS` | per-statement timeout (default 120000). The client gives up 5 seconds later if the server's reply never arrives |
| `SPANNERCG_PG_TXN_ATTEMPTS` | serialization-retry budget for job-ledger transactions (default 12) |

The server also drops a transaction that its client leaves idle for 60 seconds, or for half of `SPANNERCG_JOB_TTL_MS` if that is shorter. A laptop that sleeps mid-write therefore can't block the next index of the same repo.

**Stale exports fail loudly.** Suppose `config.json` says `postgres`, but your shell still exports `SPANNERCG_SPANNER_ENDPOINT`, `_INSTANCE` or `_PROJECT` without `SPANNERCG_SPANNER_BACKEND`. Upstream would quietly treat that as a Cloud Spanner environment profile. Here the command stops and names the variable instead. Unset it, or set `SPANNERCG_SPANNER_BACKEND=postgres`.

## Layout

The backend uses one PostgreSQL database. Each Spanner database becomes a **schema** with the same name:
- the catalog: `codegraph-registry`
- one graph per repo: `cg-<repo>`

Names are quoted identifiers, so the hyphens are fine.

- `drop-repo` deletes the repo's catalog rows, then runs `DROP SCHEMA "cg-<repo>" CASCADE`.
- Creating a schema and its tables is one transaction, so a crashed create leaves nothing behind.
- Job history older than 90 days is pruned whenever a repo registers, except the active job. This replaces Spanner's row-deletion policy.

The role in the URL needs `CREATE` on the database, to create the schemas. After that it owns them. A role without `CREATE` can still read and write schemas that another role created and granted.

## Search

Search is in-memory on Postgres too: the same `SearchShim` that serves the Spanner backends. It builds from the graph on first use.

There is no server-side search fallback. If the index can't build, search calls fail with a clear error instead of returning partial results. `SPANNERCG_NO_SEARCH_SHIM=1` disables search on this backend.

## Tests

```sh
docker run -d --name spannercg-pg -p 5432:5432 -e POSTGRES_PASSWORD=dev postgres:16
npm run build
SPANNERCG_PG_URL=postgres://postgres@localhost:5432/postgres PGPASSWORD=dev \
  npx vitest run __tests__/*-pg.test.ts
```

`SPANNERCG_PG_URL` only gates the tests. The CLI never reads it. Without it, the `*-pg.test.ts` suites run only their database-free parts.

The suites create and drop their own schemas. `full-journey-pg` also creates and drops a throwaway login role, so the URL's role must be allowed to create roles; the `postgres` superuser in the container can.

The GitHub workflow `.github/workflows/postgres.yml` runs the same suites against a `postgres:16` service.
