import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";

const require = createRequire(import.meta.url);

export const OAG_CLI_COMMANDS = [
  "doctor",
  "dogfood",
  "graph:export",
  "graph:query",
  "graph:path",
  "graph:explain",
  "graph:check",
  "graph:docs:check",
  "graph:context",
  "graph:scorecard",
  "graph:learn",
  "graph:retrieve",
  "graph:update",
] as const;

export type OagCliCommand = (typeof OAG_CLI_COMMANDS)[number];

const COMMAND_ENTRY: Record<OagCliCommand, string> = {
  doctor: "doctor.js",
  dogfood: "dogfood.js",
  "graph:export": "graphExport.js",
  "graph:query": "graphQuery.js",
  "graph:path": "graphPath.js",
  "graph:explain": "graphExplain.js",
  "graph:check": "graphCheck.js",
  "graph:docs:check": "graphDocsCheck.js",
  "graph:context": "graphContext.js",
  "graph:scorecard": "graphScorecard.js",
  "graph:learn": "graphLearn.js",
  "graph:retrieve": "graphRetrieve.js",
  "graph:update": "graphUpdate.js",
};

/**
 * Resolve the packaged offline CLI entry for a public command.
 * Entries live under @openagentgraph/kernel/dist/cli (never backend).
 */
export function resolveOagCliEntry(command: string) {
  if (!(command in COMMAND_ENTRY)) return undefined;
  const kernelRoot = path.dirname(require.resolve("@openagentgraph/kernel/package.json"));
  return path.join(kernelRoot, "dist", "cli", COMMAND_ENTRY[command as OagCliCommand]);
}

export function renderOagCliHelp() {
  const lines = [
    "OpenAgentGraph CLI (oag) — offline static graph tools",
    "",
    "Usage:",
    "  oag <command> [options]",
    "",
    "Commands:",
    ...OAG_CLI_COMMANDS.map((command) => `  ${command}`),
    "",
    "Notes:",
    "  - Provider-free; no backend server, SQLite, or Product Graph runtime.",
    "  - oag dogfood = offline_static scan/export only (not full Product Graph dogfood).",
    "  - Full Product Graph dogfood (monorepo): npm run dogfood -- --workspace <path>",
    "  - graph:check --product-graph-id requires the monorepo backend graph:check entry.",
    "  - All graph commands require --workspace <path>.",
    "",
    "Scan policy (shared by offline graph commands):",
    "  --ignore-sources <list>   Default: gitignore,oagignore (dockerignore OFF)",
    "  --include <pattern>       Repeatable. Overrides ignore sources + global/nested defaults",
    "                            (not containment, .git metadata, or --exclude).",
    "  --exclude <pattern>       Repeatable. Wins over --include.",
    "  --include-nested-repositories",
    "                            Allow traversal into nested checkouts that are not otherwise",
    "                            ignored. Does not override .gitignore/--exclude. Never scans .git.",
    "",
    "Examples:",
    '  oag doctor --workspace "./my-app"',
    '  oag dogfood --workspace "./my-app"              # offline static dogfood',
    '  oag graph:export --workspace "./my-app" --offline-only --redact-root',
    '  oag graph:query --workspace "./my-app" --mode code "entry point"',
    '  oag graph:path --workspace "./my-app" "MainViewModel" "PlaybackService"',
    '  oag graph:docs:check --workspace "./my-app" --json --suggest',
    '  oag graph:context --workspace "./my-app" --goal "orient me" --intent security --json',
    "  graph:context --intent: auto|code|tests|security|docs|setup|graph|general (default auto)",
    "  graph:context --no-verification: omit the verification plan and likely files/tests (included by default)",
    '  oag graph:check --workspace "./my-app" --json  # offline fusion+harness check',
    "  graph:check --mode hard|warn  hard=nonzero exit when combined ok false;",
    "                              warn=exit 0 but still reports ok:false / needs_attention",
    '  oag graph:scorecard --workspace "./my-app" --agentic-sdlc --json',
    '  oag graph:learn --workspace "./my-app" --json',
    '  oag graph:retrieve --workspace "./my-app" --id "oag:node:<id>" --json',
    '  oag graph:update --workspace "./my-app"',
  ];
  return lines.join("\n");
}

export function packageRootDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}
