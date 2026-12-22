# Plan: cross-repo gRPC links

Status: implemented. The links were checked by pushing copies of the four local indexes to a throwaway registry: all 33 cross-repo methods and the 152 inside the monorepo are linked, all 33 match the source, and the section added at most 18 ms to explore. The four repos were re-synced on 2026-12-22, and the live registry has the same 33 and 152 methods.

## Problem

Every graph edge connects two symbols in the same repo. When service A calls service B over gRPC, the path stops at A's generated client. B's handler shows no callers, so an agent can wrongly conclude that it is safe to change.

The registry already has a cross-repo layer (`symbol_defs`, `symbol_refs`, `lookupSymbol`), but only tests read it. It also joins on identical SCIP symbols. gRPC never matches that way, because each repo generates its own code under its own name:

| Side | Symbol for the same method |
|---|---|
| Go client | `.../services/orders/OrderServiceClient#CreateOrder` |
| Kotlin server | `com/acme/orders/proto/OrderServiceGrpcKt#OrderServiceCoroutineImplBase#createOrder()` |

Across the five repos on our instance, that join returns 0 rows.

## Goal

For a method that calls or implements a gRPC method, `spannercg_explore`, `spannercg_callers`, `spannercg_callees` and `spannercg_impact` also list the other end in every repo on the instance.

Queries with no gRPC link keep today's output, byte for byte, as long as the registry answers.

## Evidence

A read-only SQL prototype over the existing index matched service name plus method name. It covered four private repos (two Go, two Kotlin), all indexed with SCIP. Test and mock files are excluded.

| Caller | Implementer | Methods linked |
|---|---|---|
| Go API | Kotlin monorepo | 28 of the 28 it calls |
| Kotlin monorepo | Kotlin service | 1 |
| Kotlin service | Kotlin monorepo | 2 |
| Go edge service | Go API | 2 |

- That is 33 cross-repo methods. The same join also links 152 methods between services inside the monorepo, which the graph lacks today for the same reason.
- 7 methods in 5 services are called but have no implementer. This is expected if their repos aren't indexed.

## Design

### One shared name per method

At push time, write an extra registry row under a synthetic symbol built from the service and method:

```
grpc . . . OrderService#CreateOrder().
```

- An **implementation** is a `symbol_defs` row pointing at the handler method.
- A **call** is a `symbol_refs` row with edge kind `calls`, pointing at the calling method.

`lookupSymbol(hash)` then returns both ends. The tables, their indexes, and the purge and removed-file handling all work as they are. There is **no schema change** on Spanner or Postgres.

The first letter of the method is upper-cased on both sides, because Kotlin generates `createOrder` for `CreateOrder`.

### Where the rows come from

| | Calls | Implementations |
|---|---|---|
| **Kotlin** | `scip_ext_refs`: `calls` to `<S>GrpcKt#<S>CoroutineStub#<m>()` | `scip_ext_refs`: `overrides` of `<S>GrpcKt#<S>CoroutineImplBase#<m>()` |
| **Go** | `calls` edges with `scip` provenance into `<S>Client::<M>` in a `*_grpc.pb.go` file | methods of a struct with a `scip` `references` edge to `Unimplemented<S>Server` in a `*_grpc.pb.go` file |

Two rules prevent false links in Go:

- **Do not use the `go-grpc-stub-impl` heuristic edges.** They match on method names alone. In the prototype they reported two client wrappers as servers.
- **Use only `scip` call edges.** Heuristic ones also link a hand-written interface to the generated client.

An exported method on such a struct that is not an RPC gets a row too. It never links, because no client can call it. Comparing it with the methods of `Unimplemented<S>Server` would drop real rows: a stateless sync that edits the server file does not load those methods. It did not load `Unimplemented<S>Server` itself either, because the Go extractor does not report embedded types from another package. `spanner-hydrate.ts` now loads it by name.

Skip callers and handlers in generated and mock files. `isGeneratedFile` is not enough: it misses `*GrpcKt.kt`, `mock_*.go` below the repo root, and ordinary filenames inside a `mock/` or `mocks/` directory. `grpc-links.ts` checks for these itself, because changing the shared function would change ranking elsewhere.

### Why not read the `.proto` files

The first idea was to index the shared schema repo to translate between names. The prototype shows it isn't needed yet: 64 of 65 services have a unique name, and the two that share one have no method in common. Skipping it avoids a new parser and any dependency on which schema version each repo pins.

The cost is that two unrelated services with the same service **and** method name would be linked. So the output says how the link was made. If a real collision appears, add the proto package to the name. Go already has it in `<S>_<M>_FullMethodName`. Kotlin would need `java_package` from the `.proto` files.

### Reading

Links are looked up at query time and never stored as graph edges, because re-indexing one repo would leave edges in the others stale.

1. Find the repo id. `getCodeGraph` returns only the graph, so the handlers need it passed along: from the router for `repo` queries, and from `resolveRegistryTarget` for the default project and `projectPath`. No repo id means no section.
2. For the symbols shown, read all `grpc` rows of their files. The primary key starts with repo and file, so this is a narrow read.
3. Match rows to symbols by node id. A node id includes the line number, so any local edit above a method changes it until the next push. If the id does not match, match an implementation by method name, ignoring the case of the first letter. If a file has rows that still match nothing, list them as links for the file, not for the symbol.
4. Look up the other end by hash.
5. Get the other end's name and line from its own graph, through `RepoRouter.open` and the node id. The registry has neither, apart from the first call line in `symbol_refs`. If that graph cannot be read, show the file and `Service/Method` only.
6. Add the section below, leaving out the row for the symbol itself.

```
**Across repos (gRPC, matched by service and method name)**
- `BookingHandler.createOrder` implements `OrderService/CreateOrder`
  - called by acme/api — `orderService.CreateOrder` — internal/services/order.go:84
```

- **One hop only.** Impact lists direct callers in other repos and does not continue into their graphs. The section says so, and names the repo to query next.
- **Links between services in one repo** are listed too, since they are missing from the graph today.
- **Limits:** 10 links per answer, production before tests, then a count of the rest.
- **Order:** repo, file, line, so every backend gives the same answer.
- **Registry unavailable:** keep the normal answer and add one line saying that cross-repo links were not checked. Never return an error. Use the timeout approach in `RepoRouter` with a limit of about 1 second, because its own 8 seconds would slow every query. Remember a failure briefly so that the next queries do not wait again.
- **No local callers or callees:** `handleCallers` and `handleCallees` return early in this case. The section must be added there too, since a handler with no local callers is the main case for this feature.
- **Long answers:** output is cut at a fixed length, so reserve room for the section before the cut.
- **No registry configured:** no section.
- **No links found:** say nothing. An empty result cannot prove there are no callers.

### Existing repos

Unchanged files are skipped on push because their fingerprint matches, so they would never get the new rows. Add a version string to the fingerprint in `pushRegistry` only. The next push from a full local index then rewrites each repo's registry rows once, and graph rows are untouched. `__tests__/helpers/row-sample-oracle.ts` recomputes this fingerprint and must change with it.

**A stateless sync must not do this rewrite.** `sync --no-local-state` lists every file but does not load `scip_defs` or `scip_ext_refs` for the unchanged ones. With a new version string, every file would look changed, and the push would replace the unloaded files' rows with nothing. That would remove all their symbols, not only the gRPC ones. `pushRegistry` already prevents this: a stateless sync passes the files it did not load as `unloaded`, and their rows and receipts stay as they are.

The command to upgrade a repo is `spannercg sync --scip <artifact>` with a full local index. Without a local index, use `spannercg drop-repo` and then `spannercg index --scip <artifact>`, because `index` refuses a repo that is already indexed. Without `--scip`, the guard refuses to push to a repo that was indexed with SCIP. `sync --quiet` does not push at all.

Both repos need this push before a link between them appears. An older client that pushes afterwards sees every fingerprint as changed, so it rewrites the whole repo and removes **all** its gRPC rows. Mixed versions would keep undoing each other, so upgrade CI and local installs together.

## Code changes

| File | Change |
|---|---|
| `src/registry/grpc-links.ts` (new) | Pure functions: build the shared name, turn Kotlin refs and Go edges into rows |
| `src/registry/registry-push.ts` | Add those rows to each bundle; registry fingerprint version |
| `src/registry/registry-store.ts`, `pg-registry-store.ts` | One new read: `grpc` rows for a set of files in a repo |
| `src/db/spanner-hydrate.ts` | Load `Unimplemented<S>Server` for edited Go files |
| `src/mcp/repo-router.ts` | Bounded, cached access to the two lookups |
| `src/mcp/grpc-section.ts` (new) | Match rows to the shown symbols, look up and render the section |
| `src/mcp/tools.ts` | Call it from the four handlers, including their early returns; pass the repo id along |
| `CHANGELOG.md`, `using-spannercg.md` | One entry and one paragraph |

This feature is not specific to Postgres, so it could go upstream. Until then, keeping the logic in one new file limits rebase conflicts. `PublicShape<RegistryStore>` forces both stores to gain the new read.

No new tool or setting.

## Steps

1. Write `grpc-links.ts` -> verify: unit tests for each table cell above, method casing, a client wrapper that must not count as a server, and mock and generated files in subdirectories.
2. Add the rows on push -> verify: a two-repo test (Go client, Kotlin server) finds both ends with `lookupSymbol`. A second push writes nothing. Removing the call removes its row. A stateless sync over receipts from the old version leaves the unloaded files' rows in place.
3. Add the read and the section -> verify: `-pg` and `-omni` tests pass, existing tool tests pass **without being edited**, and an unreachable registry still returns the normal answer within the time limit. Also cover a handler with no local callers, a local edit that shifts lines before the query, and another repo whose graph cannot be opened.
4. Check how existing repos update -> verify: `spannercg sync --scip <artifact>` with no source changes and the same artifact adds the rows. Document this command.
5. Re-sync the four repos -> verify: the criteria below.

Run vitest with an isolated `GIT_CONFIG_GLOBAL`, because the suite otherwise writes to the global git hooks folder.

## Success criteria

- All 33 cross-repo methods from the prototype are linked, and any difference is explained.
- All 33 cross-repo links are checked against the source, with no false link. A sample of 15 could miss a false-link rate of up to about 18%.
- `spannercg_callers` on the Kotlin handler lists the Go caller with the right file and line.
- `spannercg_callees` on the Go caller lists the Kotlin handler.
- Explore gets no more than 200 ms slower on the local Postgres backend. This limit is a starting point, not a measurement.

## Known gaps

- **SCIP is required on both sides.** Without it, a repo contributes no links.
- **Generated Go code must be in the index.** In the prototype, one Go server was missed because its generated file is not in the graph.
- **Stubs in the other place.** The Go rule needs the generated client in the index, and the Kotlin rule needs the stubs outside it. Go stubs from a shared module, or Kotlin stubs that are indexed, give no links. Neither occurs in the three local indexes checked (the Go API and two smaller repos).
- **One row per file and method.** If two functions in a file call the same gRPC method, the row holds only the first. A query for the second shows the link for the file, not for the function. This affects none of the 28 methods that the Go API calls.
- **Go rows can be out of date.** They depend on other files, but a file is pushed again only when its own content or SCIP document changes. For example, if a struct and its methods are in different files, embedding `Unimplemented<S>Server` may not add the rows for the methods. No such case was found: the Go API's only server is in one file.
- **Calls to a service in an unindexed repo** show nothing.

## Not included

- HTTP calls between services. The target URL usually comes from config, so these need a hand-written list.
- Queues and events.
- Languages other than Go and Kotlin. Java and TypeScript would each need a row in the table above.
- Library links, such as shared classes from a common package. The existing symbols may already match there, and the same section could show them later.
- Following a path through several repos in one query.
