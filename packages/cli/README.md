# @openagentgraph/cli

Public npm CLI facade for OpenAgentGraph **offline** static graph workflows.

Production dependencies are `@openagentgraph/kernel` and `@openagentgraph/shared` only
(no backend server, MCP, provider SDKs, or SQLite).

## Requirements

- Node.js >= 20.19.0
- Optional .NET SDK for Roslyn-backed C# symbol extraction
- No provider key required
- No OpenAgentGraph backend service required

## Install

```bash
npm install -g @openagentgraph/cli
```

## Commands

```bash
oag doctor --workspace "<path>"
oag dogfood --workspace "<path>"   # offline_static only (not Product Graph/SQLite)
oag graph:export --workspace "<path>" --offline-only --redact-root
oag graph:query --workspace "<path>" --mode code "<query>"
oag graph:path --workspace "<path>" "<from>" "<to>"
oag graph:explain --workspace "<path>" "<node-or-file>"
oag graph:check --workspace "<path>" [--mode hard|warn] [--json]
oag graph:docs:check --workspace "<path>" --json --suggest
oag graph:context --workspace "<path>" --goal "<goal>" [--intent security] [--no-verification] --json
oag graph:scorecard --workspace "<path>" --agentic-sdlc --json
oag graph:learn --workspace "<path>" --json
oag graph:retrieve --workspace "<path>" --id "oag:node:<id>" --json
oag graph:update --workspace "<path>"
```

`graph:query --mode` accepts `code`, `docs`, or `balanced`. No provider key is required for any graph command.

`graph:context` includes the verification plan and likely files/tests by default. Pass `--no-verification` to omit them. The older `--include-verification` flag still works; if both are present, the last one wins.

`oag graph:update` refreshes `.oag/graph.json`, `.oag/graph-manifest.json`, and the wiki index from the current sources. In a workspace whose inputs include JavaScript or TypeScript files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`, `.cts`, `.cjs`), any change is currently rebuilt with a full scan, because the partial rescan cannot yet reproduce JS/TS import resolution; this favors correct relationships over update speed, so such updates cost about as much as `graph:export`. With `--report`, an update that changes the graph (not a noop) also rewrites `GRAPH_REPORT.md` and binds it to the inputs captured before that update scanned. Report freshness means the report matches those captured inputs; it is not proof that the graph's relationships are complete or correct. If the inputs could not be fully read, the report is not certified fresh. A noop update writes nothing, so it does not repair an absent or stale report. `graph:update` never regenerates `.oag/graph.html`; run `oag graph:export` for the HTML view.

`graph:check` combines **fusion/graph integrity** and **agent harness readiness**:

| Combined outcome | `status` | `ok` |
|------------------|----------|------|
| Fusion fail | `graph_check_failed` | `false` |
| Fusion pass, harness fail | `graph_check_needs_attention` | `false` |
| Both pass | `graph_check_passed` | `true` |

`--mode hard` (default): nonzero exit when combined `ok` is false.
`--mode warn`: exit 0 for advisory CI, but JSON/human still report `ok: false` / `NEEDS ATTENTION` (never rewrites failure to PASS).
Component fields: `fusionOk`, `harnessOk`, `failingComponents`, `reasonCodes`.

`oag dogfood` reports `mode: "offline_static"`, `productGraphApplied: false`, `databaseUsed: false`.
Full Product Graph dogfood (monorepo): `npm run dogfood -- --workspace <path>`.
`oag graph:check --product-graph-id` is unsupported offline; use the monorepo backend `graph:check` entry for Product Graph fusion.

`oag doctor` provides read-only workspace diagnostics and does not test future write success; commands that write graph artifacts report their own errors. In JSON output, `workspace.oagWriteAccess` changed from boolean to `"not_probed"`; consumers must handle this field explicitly rather than relying on truthiness. This diagnostic scope does not constitute a no-subprocess or no-network guarantee.

## Local development

From the monorepo root:

```bash
npm run build --workspace=packages/shared
npm run build --workspace=packages/kernel
npm run build --workspace=packages/cli
node packages/cli/dist/bin.js --help
```

## Packaging status

The CLI's production dependencies are the matching `@openagentgraph/kernel` and `@openagentgraph/shared` package versions (no backend). The package test suite includes an `npm pack --dry-run` file-list check and a clean-pack install smoke test; these are repository tests to run for a given revision, not evidence that a particular published or candidate tarball has been clean-installed.
