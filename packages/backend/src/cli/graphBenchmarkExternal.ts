import fs from "fs/promises";
import path from "path";
import {
  evaluateGraphExternalBenchmarkSuite,
  formatGraphExternalBenchmarkReport,
  formatGraphExternalBenchmarkSummaryLine,
  parseGraphExternalBenchmarkCategoryId,
} from "@openagentgraph/shared";
import {
  cleanupExternalBenchmarkWorkspace,
  resolveExternalBenchmarkWorkspace,
  runGraphExternalBenchmarkCatalog,
  runGraphExternalBenchmarkForWorkspace,
} from "../scanner/kernel/graphExternalBenchmarkRunner.js";
import { resolvePackageWorkspaceRoot } from "./productGraphDataDir.js";
import { runGraphBenchmarkRetrieval, type RetrievalMethod, type RetrievalSplit } from "./graphBenchmarkRetrieval.js";

const DEFAULT_FIXTURES_DIR = "tests/fixtures/graph";

interface GraphBenchmarkExternalCliOptions {
  workspace?: string;
  clone?: string;
  category?: string;
  catalog: boolean;
  fixtures?: string;
  json: boolean;
  report: boolean;
  output?: string;
  includeUpdateBenchmark: boolean;
  changedFiles?: number;
  tasks?: string;
  repos?: string;
  split?: RetrievalSplit;
  method?: RetrievalMethod;
}

function readRequiredCliValue(argv: string[], index: number, flag: string) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value.`);
  }
  return value;
}

function parseArgs(argv: string[]): GraphBenchmarkExternalCliOptions {
  const options: GraphBenchmarkExternalCliOptions = {
    catalog: false,
    json: false,
    report: false,
    includeUpdateBenchmark: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--workspace") {
      options.workspace = readRequiredCliValue(argv, index, "--workspace");
      index += 1;
    } else if (arg === "--clone") {
      options.clone = readRequiredCliValue(argv, index, "--clone");
      index += 1;
    } else if (arg === "--category") {
      options.category = readRequiredCliValue(argv, index, "--category");
      index += 1;
    } else if (arg === "--fixtures") {
      options.fixtures = readRequiredCliValue(argv, index, "--fixtures");
      index += 1;
    } else if (arg === "--output") {
      options.output = readRequiredCliValue(argv, index, "--output");
      index += 1;
    } else if (arg === "--changed-files") {
      options.changedFiles = Number(readRequiredCliValue(argv, index, "--changed-files"));
      index += 1;
    } else if (arg === "--tasks") {
      options.tasks = readRequiredCliValue(argv, index, "--tasks");
      index += 1;
    } else if (arg === "--repos") {
      options.repos = readRequiredCliValue(argv, index, "--repos");
      index += 1;
    } else if (arg === "--split") {
      const split = readRequiredCliValue(argv, index, "--split");
      if (split !== "tune" && split !== "held-out" && split !== "all") {
        throw new Error("--split must be tune, held-out, or all.");
      }
      options.split = split;
      index += 1;
    } else if (arg === "--method") {
      const method = readRequiredCliValue(argv, index, "--method");
      if (method !== "oag" && method !== "ripgrep") throw new Error("--method must be oag or ripgrep.");
      options.method = method;
      index += 1;
    } else if (arg === "--catalog") {
      options.catalog = true;
    } else if (arg === "--include-update-benchmark") {
      options.includeUpdateBenchmark = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--report") {
      options.report = true;
    } else {
      throw new Error(`Unknown graph:benchmark:external option: ${arg}`);
    }
  }

  if (options.tasks) {
    if (!options.repos) throw new Error("--tasks requires --repos with local bare repositories.");
    if (options.catalog || options.workspace || options.clone || options.category || options.fixtures
      || options.includeUpdateBenchmark || options.changedFiles !== undefined || options.report) {
      throw new Error("--tasks cannot be combined with the external scorecard options.");
    }
    return options;
  }
  if (options.repos || options.split || options.method) throw new Error("--repos, --split, and --method require --tasks.");
  if (!options.catalog && !options.workspace && !options.clone) {
    throw new Error("graph:benchmark:external requires --workspace, --clone, --catalog, or --tasks.");
  }
  if (options.catalog && (options.workspace || options.clone)) {
    throw new Error("--catalog cannot be combined with --workspace or --clone.");
  }
  if (options.workspace && options.clone) {
    throw new Error("--workspace cannot be combined with --clone.");
  }
  if (options.changedFiles !== undefined && (!Number.isFinite(options.changedFiles) || options.changedFiles < 1)) {
    throw new Error("--changed-files must be a positive number.");
  }

  return options;
}

export async function runGraphBenchmarkExternalCli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.tasks && options.repos) {
    const payload = await runGraphBenchmarkRetrieval({
      manifest: options.tasks,
      repos: options.repos,
      split: options.split ?? "tune",
      method: options.method,
    });
    const document = JSON.stringify(payload, null, 2);
    if (options.output) await fs.writeFile(path.resolve(options.output), document + "\n", "utf8");
    if (options.json) console.log(document);
    else for (const { split, overall } of payload.cohorts) {
      console.log(`${payload.method} ${split}: ${overall.tasks} tasks, recall@5 ${overall.recallAt5.toFixed(3)}, recall@10 ${overall.recallAt10.toFixed(3)}, ${overall.budgetRefusals} budget refusals`);
    }
    return payload;
  }
  const repoRoot = await resolvePackageWorkspaceRoot();
  const fixturesRoot = path.resolve(repoRoot, options.fixtures ?? DEFAULT_FIXTURES_DIR);

  let results: Awaited<ReturnType<typeof runGraphExternalBenchmarkCatalog>> = [];
  let tempRoot: string | undefined;
  try {
    if (options.catalog) {
      results = await runGraphExternalBenchmarkCatalog({
        fixturesRoot,
        includeUpdateBenchmark: options.includeUpdateBenchmark,
        changedFiles: options.changedFiles ?? 1,
      });
    } else {
      const resolved = resolveExternalBenchmarkWorkspace({
        workspaceRoot: options.workspace,
        cloneUrl: options.clone,
        fixturesRoot,
      });
      tempRoot = "tempRoot" in resolved ? resolved.tempRoot : undefined;
      const categoryId = options.category
        ? parseGraphExternalBenchmarkCategoryId(options.category)
        : "mixed-monorepo";
      results = [
        await runGraphExternalBenchmarkForWorkspace({
          categoryId,
          workspaceRoot: resolved.workspaceRoot,
          includeUpdateBenchmark: options.includeUpdateBenchmark,
          changedFiles: options.changedFiles ?? 1,
        }),
      ];
    }
  } finally {
    cleanupExternalBenchmarkWorkspace(tempRoot);
  }

  const suite = evaluateGraphExternalBenchmarkSuite(results, {
    requireAllCategories: options.catalog,
  });
  const report = formatGraphExternalBenchmarkReport(results);
  const payload = {
    ok: suite.ok,
    summary: formatGraphExternalBenchmarkSummaryLine(suite),
    results,
    errors: suite.errors,
    report,
  };

  if (options.output) {
    await fs.writeFile(path.resolve(options.output), report, "utf8");
  }

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(payload.summary);
    for (const error of suite.errors) {
      console.log(`  - ${error}`);
    }
    if (options.report) {
      console.log("");
      console.log(report);
    }
  }

  if (!suite.ok) {
    throw new Error("External benchmark suite failed.");
  }

  return payload;
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (!process.env.VITEST && /\/(?:src|dist)\/cli\/graphBenchmarkExternal\.(?:ts|js)$/.test(invokedPath)) {
  runGraphBenchmarkExternalCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
