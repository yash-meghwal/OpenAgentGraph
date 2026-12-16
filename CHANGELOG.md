# Changelog

## 1.8.0 — Unreleased · final maintenance candidate

This is a source candidate, not a published npm package or a GitHub release.
The maintained use case is local repository scanning and bounded context for coding tasks.
Active feature development has stopped.

### Changes since 1.7.0

- The CLI uses the scanner kernel and shared library directly. It no longer needs the backend, database, provider SDKs or a running server.
- Context packs distinguish recorded unresolved imports from missing evidence. File recommendations check paths and use direct import relationships to help rank shared implementations.
- Context and query check saved graph inputs before reusing them. When the evidence is stale or incomplete, they rescan in memory without rewriting the saved graph.
- Context budgets apply to the rendered JSON or Markdown. Trimming protects critical file paths and reports omissions.
- The Roslyn baseline fixture discovers the SDK on Windows and Linux. CI uses Ubuntu 24.04 for compatibility with the locked Playwright installer.

### Migrating from 1.7.0

- Build shared, kernel and CLI together. Do not mix package versions. See [source setup and package verification](README.md#run-the-offline-cli-from-this-source).
- Run a fresh offline export to regenerate saved artifacts. Changes in JS/TS workspaces can require a full rescan during `graph:update`. Use `graph:export` to refresh the HTML view.
- In `graph:context`, omitting `--budget` means 12,000 UTF-16 code units, not tokens. An explicit `40` means 40. If protected content cannot fit, the command exits nonzero without a pack. Increase the budget or narrow the goal. See [context behavior](docs/GRAPH-CONTEXT.md).
- In doctor JSON, handle `workspace.oagWriteAccess` as `"not_probed"` rather than a boolean. A diagnostic run does not establish write access.
- C# structural scanning does not require Roslyn. Semantic analysis needs a separately prepared helper; normal scans do not restore or compile it.

### Evidence and limits

In the [eight-task paired pilot](docs/BENCHMARKS.md), both conditions passed 8/8 focused checks.
With OAG, median token use rose 4.1% and tool calls rose 9.1%. Neither met the 15% savings target.
These results do not establish general speed or cost savings. The package check covers the offline CLI, not the historical UI, server, desktop app or editor extension.
