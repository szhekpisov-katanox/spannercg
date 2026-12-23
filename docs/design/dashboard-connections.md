# Plan: connections panel on the dashboard

Status: implemented.

## Problem

The registry links gRPC callers to handlers in other repos (`cross-repo-grpc.md`), but only the four agent tools show the links, one symbol at a time. The dashboard lists every repo and says nothing about how they connect. To see which repo calls which, you have to query the registry with SQL.

## Goal

The main page of `spannercg status --dashboard` shows which repo calls which over gRPC, with method counts. Each pair expands to its methods, with the file and line of the call and of the handler.

`status --html` shows the same panel. `spannercg status` in the terminal, with or without `--json`, keeps today's output and runs no extra query.

## What it looks like

The panel sits between the repo status chips and the repo cards. It folds, and is open at first. Pairs are closed at first. Names are made up:

```
Connections between repos
gRPC calls, matched by service and method name. Test files are left out.

▸ acme/api → acme/monorepo            28 methods in 13 services
▾ acme/edge → acme/api                 2 methods in 1 service
    AccountService
      GetAccount      internal/client/account.go:77   →  grpc/account_server.go:41
      ListAccounts    internal/client/account.go:98   →  grpc/account_server.go:63
▸ acme/vault → acme/monorepo           2 methods in 1 service
```

- **Names:** the `katanox/` owner is left out; other owners are shown. `/api/state.json` keeps the full names.
- **Order:** by caller name, then implementer name, as shown. Inside a pair: service, then method.
- **Several callers or handlers:** list each file on its own line.
- **Limit:** 100 methods per pair, then "and N more". The count in the heading is always the full one.
- **No links:** "No gRPC links between these repos yet. Both repos must be Go or Kotlin, indexed with SCIP, and synced since this feature was added." The panel must not claim that the repos are unconnected, because it cannot know that.
- **Registry read failed or took too long:** "Connections could not be read." The rest of the page works as usual, and the panel fills in on its own once a read succeeds.
- **Fewer than two repos:** no panel.

**Handler lines come from the implementer's graph.** The registry stores a line for calls and none for definitions, so look the handlers up there by node id, as `nameFarEnds` in `grpc-section.ts` does. On our registry this finds all 33 lines in 5 ms, and it runs only when the links are read again. If a graph cannot be read, or the id is not in it, show the file without a line.

## Design

### One query

A new read, `listGrpcLinks()`, on both registry stores:

```sql
SELECT r.symbol_norm, r.repo_id, r.file_path, r.first_line, d.repo_id, d.file_path, d.node_id
FROM symbol_refs r JOIN symbol_defs d ON d.symbol_hash = r.symbol_hash
WHERE starts_with(r.symbol_norm, $1) AND r.edge_kind = 'calls' AND r.repo_id <> d.repo_id
```

The parameter is `GRPC_SYMBOL_PREFIX`, as in `getGrpcRows`. Spanner also forces `defs_by_symbol`, as `lookupSymbol` does. Test files are dropped afterwards with `isTestFile`, because SQL cannot share that rule.

### Do not run it on every poll

No index covers `symbol_norm`, so the query scans all of `symbol_refs`. Measured on our local Postgres registry (five repos, 77,756 reference rows, 34 result rows):

| | Time |
|---|---|
| Query, median of 9 | 16 ms |
| Query, data not in memory | 389 ms |
| Today's whole snapshot, median of 9 | 58 ms |

Each open page polls every 5 seconds. That is fine at this size, but the scan grows with the whole instance, and on Cloud Spanner it would run around the clock for as long as a tab is open.

So keep the result and read again only when a repo changes. The key is the sorted list of `repo_id` and `updated_at` from `listRepos()`, which every snapshot already reads. The key changes after a finished push (`commitPoint`), after a failed one (`fail`), and when a repo is dropped. The exception is a push whose process is killed: the panel can then be out of date until the next run of that repo, which is usually the one that repairs its rows anyway. Read the key before the links: a push that lands in between is then picked up by the next poll.

`ensureRepo` and `claim` change the key too, so one push updates it four times. That is at most four reads, and only if a poll lands between the updates. Usually it is one or two.

An index on `symbol_norm` would avoid the scan, but it needs a schema change on every existing instance.

### Do not let it hold up the page

Every snapshot waits for the links, and so do search, the file viewer and the graph tab, which use the snapshot to check the repo. Without a limit, a slow read would block them all for up to 120 seconds on Postgres or 60 on Spanner.

- **Time limit:** 5 seconds for the links and the handler lines together. The agent tools allow 1 second, but they read by index, while this scans a table. This is a starting point, not a measurement.
- **After the limit:** the read goes on, and the next poll shows its result once it finishes. No other read starts meanwhile, so a scan slower than the limit still fills the panel, and scans never overlap.
- **After a failure:** do not try again for 30 seconds, the same as `LINK_FAILURE_TTL_MS` in `repo-router.ts`. Otherwise a query that always fails would run back to back. If only a graph could not be read, show the rows without its lines and read again after the same wait.
- **Its own registry connection,** kept open while the dashboard runs. `collectPortalData` closes its connection after every snapshot, and on Postgres closing waits for a running query (2.8 seconds for a 3-second query). With a shared connection, the time limit would have no effect.

### Data flow

1. `runStatusPortal` creates a links reader for `--dashboard` and `--html`. The reader holds the cached result, the time limit and the wait after a failure. It gets its two reads (links, handler lines) and its clock from outside, so tests can fake them.
2. `collectPortalData` passes the reader on as an optional `PortalSources.connections`. The text and JSON paths pass nothing, so they skip the query.
3. `buildPortalData` calls the reader with the rows from `listRepos()` and stores the grouped result in `PortalData.connections`. The field is optional: absent means not requested, `null` means the read failed.
4. `renderPortal` stays pure and draws the panel from that field with native `<details>`, like the repo cards. Repo names and paths go through `esc`.

### Keep an open page up to date

The page reloads when its signature changes: each repo's status, size, commit and latest job. Today that is not enough for this panel. Running the page's script against a simulated registry gave three cases where the page keeps old content until something else changes:

| Case | Why |
|---|---|
| A push runs during one poll and ends before the next | The page reloads during the push. The first poll after a load only sets the starting value, so the finished push looks like no change |
| A push commits between the repo read and the job read | The snapshot has the finished job but the old links |
| A read fails and a later one succeeds | The links are not part of the signature |

Two changes fix all three, and neither is enough alone:

- **Add the connections to the signature.**
- **Start from the signature of the snapshot that the page shows,** not from the first poll.

To do both, compute the signature on the server as a short hash, write it into the page, and return it from `/api/state.json`. The script then only compares two strings. A quiet page still never reloads.

A reload closes open pairs, as it does for the Details sections today. While search results are open the page does not reload, also as today.

**`/api/state.json` gains the field.** For our 33 links that is about 9 KB more. It also gains `signature`.

## Code changes

| File | Change |
|---|---|
| `src/registry/registry-store.ts`, `pg-registry-store.ts` | `listGrpcLinks()` |
| `src/portal/types.ts` | `RepoConnection`; optional `PortalData.connections` |
| `src/portal/connections.ts` (new) | Pure function: rows to grouped, sorted, limited pairs. The links reader: cache, time limit, wait after a failure |
| `src/portal/collect.ts` | Optional `PortalSources.connections`; call it with the repo rows |
| `src/portal/render.ts` | The panel and its CSS; the signature function; the reload script compares signatures |
| `src/portal/dashboard.ts` | Add `signature` to `/api/state.json` |
| `src/bin/codegraph.ts` | Create the reader in `runStatusPortal`, and close its connections on exit |
| `CHANGELOG.md`, `repo-management.md` | One entry; one line in "View every repo in the dashboard" |

No new command, option, endpoint or schema change.

## Steps

1. Add `listGrpcLinks()` -> verify: extend `__tests__/helpers/grpc-push-check.ts`, which the `-pg` and `-omni` tests share. It returns the cross-repo link, and leaves out links inside one repo and calls with no implementer.
2. Add `connections.ts` -> verify: unit tests for grouping, order, test files, two callers of one method, and the limit with its full count.
3. Add the links reader and call it from `buildPortalData` -> verify, with fake reads and a fake clock:
   - Two snapshots run the query once. A changed `updated_at` and a removed repo each run it again.
   - A failed read and one that never answers both give `null` within the limit, and are tried again only after 30 seconds.
   - An unreadable implementer graph gives a file without a line.
   - No reader means no query and no field.
4. Draw the panel -> verify: render tests for a filled panel, a handler without a line, the empty text, the failure text, one repo, an absent field, and escaping.
5. Change the reload check -> verify: run the page's script against a fake server for the three cases above. Each ends with the new links on the page, and ten quiet polls cause no reload.
6. Check the real page -> verify: the criteria below, in a browser, on a separate `--port` so that a running dashboard is left alone.

Existing `portal-*` tests pass **without being edited** after every step.

Run vitest with an isolated `GIT_CONFIG_GLOBAL`, because the suite otherwise writes to the global git hooks folder.

## Success criteria

- On the local instance the panel shows four pairs with 28, 2, 2 and 1 methods, the same 33 that were checked against the source.
- Every handler in the panel has a line, and a sample of them is correct.
- A `sync` that adds or removes a gRPC call changes an open page without a manual reload, also when the push is running during a poll. Open search results delay this until they are closed.
- With a links query that never answers, the page and search still answer, at most 5 seconds late.
- Ten polls with no repo change run the query once.
- `spannercg status` and `status --json` give the same output as before for the same data.

## Not included

- **Opening a file from the panel.** The viewer needs stored source, which most repos leave off.
- **Calls between services in one repo.** There are 152 such methods in the monorepo, and they don't answer "how are repos connected".
- **Calls to a service that isn't indexed.** The monorepo has 7. They could show which repo to onboard next, and need a second query.
- **A drawn graph of repos.** With four pairs, a list is easier to read.
- **Links in the call graph tab.** That is a separate, larger change, because the tab loads one repo's graph.
