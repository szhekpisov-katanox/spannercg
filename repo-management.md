# Manage repos on the shared instance

This guide is for the platform team that operates the shared SpannerCG instance. It covers the lifecycle of an indexed repo: onboarding, syncing, monitoring, and removal.

If you haven't created an instance or indexed your first repo yet, complete the [quick start](README.md#get-started) first.

## Table of contents

- [Prerequisites](#prerequisites)
- [Key terms](#key-terms)
- [Onboard repos](#onboard-repos)
- [View every repo in the dashboard](#view-every-repo-in-the-dashboard)
- [List every repo in the terminal](#list-every-repo-in-the-terminal)
- [Inspect one repo](#inspect-one-repo)
- [Sync a repo](#sync-a-repo)
- [Drop a repo](#drop-a-repo)
- [Drop a repo and add it back](#drop-a-repo-and-add-it-back)
- [Troubleshoot repo management](#troubleshoot-repo-management)
- [Command reference](#command-reference)

## Prerequisites

- You completed the [quick start](README.md#get-started): the shared instance exists, and this machine is configured through `spannercg setup`.
- You are signed in to Google Cloud: `gcloud auth application-default login`.
- Your account has the `roles/spanner.databaseUser` role on the instance. Creating new databases also requires `roles/spanner.databaseAdmin`.

## Key terms

These terms appear throughout the command output:

| Term | Meaning |
|---|---|
| Shared instance | The one Spanner instance that serves your whole team. |
| Machine config | The connection settings that `spannercg setup` or `spannercg connect` saves on each machine. This is the only place cloud coordinates (project, instance, catalog database) live. Every command reads them from here, or from `SPANNERCG_*` environment variables in CI. |
| Graph database | Each indexed repo gets one database on the instance. The name is `cg-` plus the repo ID: repo `acme/payments-service` gets database `cg-acme-payments-service`. |
| Catalog | One small database on the instance that lists every indexed repo and where its graph database lives. `spannercg status` and `spannercg repos` read it. Some command output calls its records the registry. |
| `spannercg.json` | A small file committed in each repo. It carries only the repo's identity (`repoId`) and your exclude patterns — never a project, instance, or database name. |

## Onboard repos

To onboard a repo, run the following commands from its checkout:

1. Analyze the repo and apply the recommended exclude patterns:

   ```bash
   spannercg census
   ```

2. Build the graph and publish it to the instance:

   ```bash
   spannercg index --scip SCIP_FILE
   ```

   Replace `SCIP_FILE` with the path to a [SCIP](https://github.com/sourcegraph/scip) index from your CI build. Repeat `--scip` once per compiler toolchain; a mixed Java and Python repo passes two. The flag also accepts a directory that holds all the artifacts. To build them, see [SCIP build recipes](docs/examples/scip-build-recipes/README.md).

3. Commit the repo ID that `index` wrote. The committed ID is how engineers' coding agents find this repo's knowledge and answer questions from it:

   ```bash
   git add spannercg.json && git commit -m "spannercg: onboard to shared graph"
   ```

Repeat these steps for each repo. All repos share the one instance, and engineers can query any of them by name.

**Note:** The repo ID defaults to the repo's git origin name, such as `acme/payments-service`, or to the folder name when there is no origin. `index` confirms it once and writes it to `spannercg.json`. Cloud coordinates are never written to the repo; every command reads them from the machine config.

**Note:** `spannercg index` works without `--scip`, but symbol references then resolve by best-effort name matching instead of compiler-verified data. Answer quality may vary. For the full output of each onboarding command, see the [quick start](README.md#get-started).

## View every repo in the dashboard

The dashboard is the quickest way to inspect the instance. To start it, run the following command from any directory:

```bash
spannercg status --dashboard
```

The output is `SpannerCG status dashboard is live at http://127.0.0.1:7317/`. Open that URL in a browser.

![SpannerCG dashboard showing every repo on the instance, with one repo's details expanded](assets/dashboard-repo-details.png)

The page shows the whole instance and refreshes itself:

- Instance totals: repos, nodes, edges, and files.
- Connections between repos: which repo calls which over gRPC, with the methods, files, and lines. This covers Go and Kotlin repos indexed with SCIP.
- A summary row per repo: status, size, languages, indexed commit, and build age.
- Expandable details per repo, matching `spannercg status --repo`: the graph database and indexed commit, the symbol and relationship breakdowns, the compiler-verified share, and the latest run. A `failed` run shows its error message, and an `indexing` repo's numbers advance as the build runs.
- A code search box for exploring any repo's code from the browser. For that workflow, see [Search code in the dashboard](using-spannercg.md#search-code-in-the-dashboard).

Options:

- `--port`: serve on a different port. The default is 7317. The dashboard is only reachable from the machine it runs on, so run the command on the machine that displays it.
- `--html FILE`: write a one-time snapshot of the page to a file instead of serving it, for reports or incident records.

## List every repo in the terminal

For scripts or a quick check without a browser, the same view is available as text. Run the following command from any directory:

```bash
spannercg status
```

The output is similar to the following:

```
SpannerCG Status — shared instance

Instance:  spanner-code-knowledge   (project acme-prod)
Catalog:   spannercg-reg
Repos:     3   (3 healthy)
Totals:    32,881 nodes · 107,640 edges · 2,533 files

REPO                   STATUS   FILES  NODES   EDGES   VERIFIED  BUILT   COMMIT    LANGUAGES
acme/payments-service  healthy  1,268  18,450  61,204  94%       2h ago  6787b7c5  java, python
acme/checkout-web      healthy  802    9,311   30,542  91%       1d ago  9f8e7d6c  typescript
acme/inventory         healthy  463    5,120   15,894  88%       3d ago  55aa01b2  go

Explore:
  spannercg status --repo acme/payments-service                 one repo in detail
  spannercg status --dashboard                                  interactive portal — code search & call-graph exploration (--html <file> writes a shareable page)
  spannercg explore "<symbols>" --repo acme/payments-service    ask about the code from the terminal
```

The `STATUS` column shows each repo's health:

| Status | Meaning |
|---|---|
| `healthy` | The last build succeeded and the graph is current. |
| `indexing` | A build is running now. |
| `stale` | The graph was built long ago. Sync the repo. |
| `failed` | The last build failed. See [Troubleshoot repo management](#troubleshoot-repo-management). |
| `never` | The repo is registered but no build has completed yet. |
| `wedged` | A build stopped without finishing. Rerun `spannercg sync`. |

For a compact list, run `spannercg repos`. Both commands accept `--json` for scripts and monitors.

When you run `spannercg status` inside an onboarded checkout, the output adds a line that points at that repo's row. In a checkout that isn't onboarded yet, it points at `spannercg index` instead.

## Inspect one repo

To see one repo's details, run the following command:

```bash
spannercg status --repo REPO_ID
```

Replace `REPO_ID` with the repo's ID or any unambiguous part of it. For example, `--repo payments` matches `acme/payments-service`. You don't need a checkout of the repo.

The output is similar to the following:

```
SpannerCG Status — acme/payments-service

Status:            healthy
Built:             2h ago   (commit 6787b7c5)
Indexed with:      v0.1.2

Location:
  GCP project:      acme-prod
  Spanner instance: spanner-code-knowledge
  Graph database:   cg-acme-payments-service

Scale:
  Files:   1,268
  Nodes:   18,450
  Edges:   61,204   (3.3 per node)
  ~LoC:    189,040
  Languages:
    java         795 files
    python       473 files

Answer quality:
  Compiler-verified relationships:  94%
  SCIP coverage:                    97% (1,230 files)
  References resolved:              99%

Recent runs:
  sync   DONE           6787b7c5fb4b in 41s
  sync   DONE           1a2b3c4d5e6f in 38s
  index  DONE           0f9e8d7c6b5a in 65s
```

In the `Answer quality` section, repos indexed with `--scip` show compiler-verified percentages in the 90s. If one repo is far below its peers, it was probably indexed without its SCIP artifact.

## Sync a repo

Syncing updates a repo's graph after changes merge. Only the changed files transfer.

1. Update the checkout:

   ```bash
   git pull
   ```

2. Sync, passing SCIP artifacts for the same toolchains that you index with:

   ```bash
   spannercg sync --scip SCIP_FILE
   ```

   Replace `SCIP_FILE` with the latest artifact from your CI build. The artifact must be built from the same commit that you're syncing; an artifact left over from an earlier build describes older code.

   The output is similar to the following:

   ```
   ┌  Syncing codebase knowledge
   │
   ◆  Synced 3 changed files
   │
   ●  3 modified — 41 symbols updated in 1.2s
   │
   └  Done
   ```

**Note:** If you sync without `--scip` over a graph that has compiler-verified coverage, the command refuses to publish and exits with code 1, because the synced files would downgrade to best-effort matching. Pass `--no-scip-guard` to accept the downgrade for that run (on repos whose registry policy requires SCIP, the requirement stays in place for later runs).

### Sync from CI

Most teams run sync as a CI job on every merge to the main branch, so the graph stays current without an operator. The job needs no state on the runner: sync reads what it needs from the shared instance, transfers only the delta, and leaves nothing behind — a fresh runner every time is the normal case, even on very large repos.

```bash
# CI job on merge: transfers only the delta, leaves nothing on the runner
spannercg sync --scip SCIP_FILE
```

First-time onboarding works from CI the same way: run `spannercg census --yes` to apply the recommended excludes without prompts, then `spannercg index --scip SCIP_FILE`. The runner needs no machine config: set the `SPANNERCG_SPANNER_*` and `SPANNERCG_REGISTRY_*` environment variables to point the job at the instance (env-pinned runs with no `.spannercg/` automatically run with `--no-local-state`, and you can pass `--no-local-state` explicitly on any configured machine to avoid leaving `.spannercg/` in the repo). See the [command reference](#command-reference).

## Drop a repo

Dropping a repo deletes its data from the instance:

- Its graph database.
- Its catalog records.

The committed `spannercg.json` is untouched. It holds only the repo ID and your exclude patterns, and a later re-index reuses both.

**Caution:** Dropping takes effect immediately. Engineers' agents lose answers for this repo until you index it again.

To drop a repo, run the following command:

```bash
spannercg drop-repo REPO_ID
```

The command shows what it will delete and asks you to type the repo ID to confirm. Pass `--yes` to skip the confirmation in scripts. The output is similar to the following:

```
┌  Deleting the remote codebase knowledge for "acme/payments-service"
│
◇  This deletes ────────────────────────────────────────────────╮
│                                                               │
│  graph database   cg-acme-payments-service                    │
│  registry rows    1,268 files · 18,450 defs · 61,204 refs     │
│                   · 4 jobs of history                         │
│  last indexed     6787b7c5fb4b                                │
│  local spannercg.json keeps its repoId and excludes —         │
│  a re-index reuses them                                       │
│                                                               │
│  Attached readers lose access until the repo is re-indexed.   │
│                                                               │
├───────────────────────────────────────────────────────────────╯
│
◆  Type the repoId to confirm: acme/payments-service
│  acme/payments-service
│
●  registry: repo record removed
│
●  graph: database cg-acme-payments-service dropped
│
◆  Kept your corpus settings (1 exclude pattern) — a re-index will use them.
│
└  Re-index anytime:  spannercg index
```

**Note on local Spanner Omni:** Because Spanner Omni executes `DropDatabase` lazily in the background, `spannercg drop-repo` on a local Omni instance verifies that the database has 0 nodes and a `null` writer epoch, and keeps the verified-empty database shell (`graph: verified clean (<db> — empty database shell kept for re-index on Omni)`) so an immediate `spannercg index` on the same repo can re-index cleanly without racing a background drop.

## Drop a repo and add it back

Dropping and re-indexing rebuilds a repo's graph from scratch. Use it when syncing isn't enough:

- Builds fail repeatedly, or the graph is corrupted.
- You changed the exclude patterns and want the old corpus gone.
- A SpannerCG upgrade added extraction improvements that a sync can't backfill.

To pick up new commits, use `spannercg sync` instead. It's faster, and readers never lose access.

1. Optional: Confirm that a rebuild is required. Running `index` on a published repo refuses and shows both options:

   ```bash
   spannercg index
   ```

   ```
   ✖ "acme/payments-service" already has remote codebase knowledge (built from 6787b7c5fb4b).
   ℹ To update it with your changes:   spannercg sync
   ℹ To rebuild it from scratch:       spannercg drop-repo acme/payments-service   then   spannercg index
   ```

2. Drop the repo:

   ```bash
   spannercg drop-repo acme/payments-service
   ```

3. Re-index. The kept repo ID and exclude patterns apply automatically, so there is nothing to reconfigure:

   ```bash
   spannercg index --scip SCIP_FILE
   ```

   The output is similar to the following:

   ```
   ℹ Backend: instance spanner-code-knowledge · repo "acme/payments-service"   (machine config from setup)
   ℹ Corpus: excludes from spannercg.json (**/__fixtures__/)
   ┌  Building codebase knowledge
   │
   ◆  Indexed 1,268 files
   │
   ●  18,450 symbols, 61,204 relationships in 24s
   │
   ◆  Remote codebase knowledge: updated 1,268 files (0 unchanged) in 41s
   │
   ◆  Symbol catalog: recorded 1,268 files (0 unchanged) in 6s
   │
   └  Done
   ```

The repo comes back with the same repo ID and database name, and `spannercg.json` never changed, so engineers' clones reattach with no action on their side.

## Troubleshoot repo management

### `No Google Cloud credentials found`

Sign in, then rerun the command:

```bash
gcloud auth application-default login
```

### `Your Google Cloud sign-in has expired and needs re-authentication`

Run the same sign-in command. Some organizations require this on a fixed schedule.

### `This account cannot access Spanner instance …`

Your account is missing a role on the instance. Ask a Google Cloud admin for `roles/spanner.databaseUser`. The machine that creates databases needs `roles/spanner.databaseAdmin`.

### `Spanner instance "…" was not found`

The instance ID or project ID is wrong. Check both against what `setup` created. If you omit a project ID, the client uses your default gcloud project, which might not be where the instance lives.

### `"REPO_ID" already has remote codebase knowledge`

The repo is already indexed. To update it, run `spannercg sync`. To rebuild it, see [Drop a repo and add it back](#drop-a-repo-and-add-it-back).

### `Another indexing run is active on … (heartbeat Ns ago)`

Another machine or CI job is indexing this repo now. Wait for it to finish. If that run crashed, its claim expires on its own within about two minutes.

### `… has an unfinished knowledge build … Resume it?`

An earlier run was interrupted. Answer `Yes`. The build continues from where it stopped.

### `spannercg status` shows a repo as `wedged`

A run stopped without finishing and its heartbeat expired. Run `spannercg sync` from the repo's checkout. The new run takes over.

### Indexing reports a stale lock file

A crashed indexing run on this machine left a stale lock behind. Remove it:

```bash
spannercg unlock
```

### `No shared instance is configured on this machine`

This machine never ran `spannercg setup`. Run it once. If the machine is already configured, `setup` confirms the settings instead of asking again. In CI, set `SPANNERCG_SPANNER_INSTANCE` (and `SPANNERCG_SPANNER_PROJECT` for Cloud Spanner, or `SPANNERCG_SPANNER_BACKEND=omni` for local Spanner Omni) instead.

### `Could not reach the shared instance`

A network or VPN problem sits between you and Spanner (or for local Spanner Omni, the local `spannercg-omni` Docker container is stopped). Check connectivity (`docker ps` for local Omni), then rerun the command. The error names the specific fix when the cause is an expired sign-in or stopped local container.

### A repo is missing from the `status` table

It was never indexed, or it was dropped. Change to its checkout and follow [Onboard repos](#onboard-repos).

## Command reference

| Option | Commands | Purpose |
|---|---|---|
| `--backend <cloud\|omni>`, `--endpoint <host:port>`, `--project <id>`, `--instance <id>`, `--registry-db <name>`, `--provision` | `setup`, `connect` | Non-interactive setup and connection flags for Cloud Spanner or local Spanner Omni. |
| `--yes` | `census`, `drop-repo` | Accept the recommended answer without prompts, for CI. |
| `--scip PATH` | `index`, `sync` | Apply a CI-built SCIP artifact. Repeat once per compiler toolchain, or pass a directory that holds all the artifacts. |
| `--verbose` | `index`, `sync` | Per-stage timing breakdown, for diagnosing a slow run. |
| `--no-scip-guard` | `index`, `sync` | Publish without SCIP over a graph that has compiler-verified coverage (one-run override). |
| `--no-local-state` | `index`, `sync` | Index or sync using a temporary scratch workspace in `$TMPDIR` (deleted on exit) without creating or persisting `.spannercg/` in the repo; requires a Spanner backend. Enabled automatically for env-pinned CI writers (`SPANNERCG_SPANNER_*`) with no local `.spannercg/`. |
| `--json` | `status`, `repos` | Machine-readable output. |
| `--repo NAME` | `status` | One repo's details, no checkout needed. |
| `--port N`, `--html [FILE]` | `status` | Dashboard port; one-time HTML snapshot. |
| `SPANNERCG_SPANNER_BACKEND`, `SPANNERCG_SPANNER_ENDPOINT`, `SPANNERCG_SPANNER_PROJECT`, `SPANNERCG_SPANNER_INSTANCE` | environment | Layer 1 connection profile for CI or scripts (`cloud` or `omni`; setting any Layer 1 variable overrides `~/.config/spannercg/config.json` completely). |
| `SPANNERCG_SPANNER_DATABASE`, `SPANNERCG_REGISTRY_DATABASE`, `SPANNERCG_REGISTRY_REPO_ID` | environment | Layer 2 per-run target selectors (graph database, catalog database, and repo ID), applied atop either the env profile or `~/.config/spannercg/config.json`. |

## What's next

- For the engineer side, see [Use SpannerCG with your AI agent](using-spannercg.md).
- To build SCIP artifacts in CI, see [SCIP build recipes](docs/examples/scip-build-recipes/README.md).
