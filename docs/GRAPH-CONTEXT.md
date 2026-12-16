# graph:context

`graph:context` produces a bounded, agent-ready context pack from a workspace.

## Usage

```bash
npm run graph:context -- --workspace "<path>" --goal "fix auth bug" --lens backend-runtime --budget 12000 --json
```

The CLI includes the verification plan and likely files/tests by default in JSON and Markdown. Use `--no-verification` to omit them. `--include-verification` remains supported; if both flags are used, the last one wins.

## Output includes

- Workspace summary and support matrix
- Analyzer status and graph freshness
- Read-first nodes with retrieval ids. When a goal pack includes the verification lists, read-first seeds and likely files do not count a standalone prose "test" or "tests" request (as in "which tests cover this?") as topic evidence unless no other goal term matches an eligible candidate (a seed candidate in the selected lens, or a likely-file path); likely tests still use it, packs without the verification lists keep it in their seeds, and code-marked, compound, filename or path mentions, "spec", "tested" and "testing" are unchanged (an English heuristic; a test can still rank above its implementation on other terms).
- `likelyFiles` excludes tests; `likelyTests` requires scanner test evidence or a conventional test filename such as `cache.test.ts` or `cache.spec.ts`. A path under `tests/` is not enough. Both lists omit `tests/fixtures/` paths unless the goal names a fixture path or a `fixture-…` / `fixture_…` directory. This does not remove fixtures from the indexed graph or read-first results.
- For goal-based packs, `likelyFiles` can promote one directly imported implementation after the first two path matches. At least two distinct eligible files in the read-first or path-ranked lists must import it, including a read-first file. Only extracted file-to-file `module_dependency` edges count as votes. The voters must be a majority of its recorded importers; higher fractions win, then more votes, then path order. This can surface a shared helper whose name is absent from the goal. It does not reorder read-first nodes or change the command scope.
- Community hubs and relevant docs
- Suggested `graph:query` and `graph:path` commands
- Provenance/trust summary and risks
- Dependency resolution evidence (`dependencyEvidence`, plus a Markdown section): relative imports the scanner recorded as unresolved to an indexed file, over the whole indexed graph, with per-file occurrence counts and the scanner's clipped specifier preview (not an exact list). Bare package imports are not included. A warn-level `unresolved_dependencies_recorded` coverage warning keeps the summary visible under budget pressure; only per-file detail is trimmed. `unresolvedOccurrenceCount` is a known subtotal and `occurrenceCountIsLowerBound` marks when it is not exact. Files with dependency metadata but no usable unresolved count (missing or invalid) are listed as `unknownFiles` in every status, never counted as zero; only an explicit recorded zero supports `no_unresolved_recorded`. Status `unknown` or `not_recorded` means unknown, not "all resolved"; graphs written before this metadata was kept report `not_recorded` until re-exported. Paths are sanitized for display (absolute prefixes become `<workspace>`/`<home>` forms) without merging distinct files. These are recorded observations, not a completeness certificate or proof of a missing file.
- Retrieval hints for deeper lookups

## Safety

- No source bodies
- `--budget` is a hard limit on the document `graph:context` prints: its JavaScript string length (UTF-16 code units, not UTF-8 bytes or tokens) of the selected pretty JSON or Markdown, including CLI-added fields such as `fromCache`, excluding the terminal newline. Omitted means 12000; an explicit value is used exactly (including values below 2000). Only whole positive decimal integers are accepted (`40junk`, `1.5`, `0`, `1e4` are rejected before scanning). Lower-priority lists and per-file dependency detail are trimmed first; if the protected content still does not fit, the command fails with a `GraphContextBudgetError` (requested and measured sizes, exit code 1) and prints no pack. Likely files and tests are trimmed only when that step alone makes the document fit; otherwise they are restored while verification-plan commands and unreserved read-first nodes are trimmed, and are trimmed last only if the document still does not fit, which can cost more read-first detail but keeps more likely recommendations (every removed path is still counted and listed in `truncatedPaths`, first 32, with likely files and tests trimmed last listed ahead of the read-first omissions, in their original priority order). `estimatedSize` in the pack is the length of the pack's own compact JSON, not of the printed document. `graph:query --budget` is unchanged (a node count, default 40). The shared builder's default measure is compact pack JSON; other callers such as the MCP `oag_context` tool may add fields after building and can receive the same budget error.
- `--redact-root` hides absolute workspace paths in shareable fields
- Uses cached `.oag/graph.json` only when `.oag/graph-manifest.json` pairs with it and records complete input evidence (indexed file contents, TypeScript configuration inputs, ignore rules, scan policy and tool version) that matches the current workspace; timestamps alone do not matter. Otherwise (changed, missing, legacy or incomplete evidence) it rescans in memory for that command and reports `fromCache: false`, without rewriting any artifact: until `graph:export` or `graph:update` refreshes the cache, each such command rescans. Pass `--refresh` to always rescan. Coverage is limited to what fingerprinting reads (not installed packages or type libraries).

## Generated handoff and freshness

- The workspace-root `GRAPH_REPORT.md` written by exports is generated output: scanning and fingerprinting skip it (like `.oag/`) so it never becomes source documentation. An explicit `--include GRAPH_REPORT.md` opts it back in. Same-named files in subdirectories are ordinary documents.
- `graphFreshness` is content-based. `graph:export` records `.oag/handoff-freshness.json`, binding the exact report bytes to the content hashes of the indexed inputs and project configuration markers (such as `package.json` and `tsconfig*.json`), the TypeScript configuration files semantic scanning reads through `extends` (including transitive and non-`tsconfig`-named targets, and paths TypeScript probed but found absent), ignore rules and scanner version. `status` is `fresh` only when the report is unchanged and the current inputs match; `stale` when inputs changed; `unverified` (reported with `isStale: true`) when the binding is missing, corrupt, from another schema (including bindings written before configuration inputs were covered), or the inputs cannot be fully read or covered; `missing` when there is no report. Timestamps and touch-only changes do not affect it.
- Inputs that cannot be fully read or covered: a selected `.gitignore`/`.oagignore` (root or nested) that exists but cannot be read (a missing one is simply absent), any unreadable indexed or configuration file, and configuration TypeScript would read outside the workspace, through a link, or from an ignored or skipped path such as a `node_modules` package in `extends`. OAG does not read those files to check them; they keep freshness `unverified`.
- Cached graphs from an older scanner/ignore version are rescanned rather than reused.
- `graph:update` records the same TypeScript configuration-input evidence in `.oag/graph-manifest.json` (`inputCoverage`, captured before the scan). A changed, added, deleted or newly present configuration input forces a full rescan even when no source file changed, and so do missing (older manifests), malformed or incomplete evidence. A graph rebuilt from incomplete evidence is kept but recorded as unverified, so it is rebuilt again rather than reused. `graph:update --report` does not certify the report's freshness; run `graph:export` for a content-bound report.

## Related

- `graph:retrieve --id oag:node:<id>` for deeper neighborhoods
- `oag_context` MCP tool for the same pack in MCP clients
