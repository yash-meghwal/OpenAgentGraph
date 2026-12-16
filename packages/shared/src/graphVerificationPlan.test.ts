import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphNode } from "./codeGraph.js";
import { buildGraphAgentContextPack } from "./graphAgentContextPack.js";
import {
  buildTaskVerificationPlan,
  classifyGoalTaskIntent,
  extractContextPathTerms,
} from "./graphVerificationPlan.js";
import { buildVerificationMap, type GraphVerificationMap } from "./graphVerificationMap.js";
import type { GraphTaskVerificationSummary } from "./graphVerificationPlan.js";

function expectOnlyDiscoveredCommands(
  plan: GraphTaskVerificationSummary,
  verificationMap: GraphVerificationMap
) {
  const discovered = new Set(verificationMap.commands.map((entry) => entry.command));
  const emitted = [
    ...plan.suggestedCommands,
    ...plan.verificationPlan.beforeEditing,
    ...plan.verificationPlan.afterEditing,
    ...plan.verificationPlan.fallback,
  ];
  expect(emitted.every((command) => discovered.has(command))).toBe(true);
}

function expectNoInventedWorkspaceCommands(plan: GraphTaskVerificationSummary, scope: string) {
  const invented = [
    `npm test --workspace=${scope}`,
    `npm run test --workspace=${scope}`,
  ];
  const emitted = [
    ...plan.suggestedCommands,
    ...plan.verificationPlan.beforeEditing,
    ...plan.verificationPlan.afterEditing,
    ...plan.verificationPlan.fallback,
  ];
  expect(emitted.some((command) => invented.includes(command))).toBe(false);
}

function makeGraph(paths: string[]): UnifiedCodeGraph {
  return {
    schemaVersion: "1",
    workspaceRoot: "/workspace",
    generatedAt: "2026-06-29T00:00:00.000Z",
    activeScannerIds: ["typescript"],
    diagnostics: [],
    nodes: paths.map((filePath, index) => {
      const kind = filePath.endsWith(".md")
        ? "doc_file"
        : /tests?|spec/i.test(filePath)
          ? "test"
          : filePath.includes("workflows/")
            ? "config_file"
            : "code_file";
      return {
        id: `node:${index}`,
        kind,
        label: filePath.split("/").pop() ?? filePath,
        path: filePath,
      };
    }),
    edges: [],
  };
}

describe("graphVerificationPlan", () => {
  it("never treats a pathless symbol's display label as a file", () => {
    const graph = makeGraph(["src/ledger.ts"]);
    graph.nodes.push({ id: "sym", kind: "symbol", label: "ledgerFactory" });
    const plan = buildTaskVerificationPlan({ graph, goal: "ledger", queryMode: "code" });
    expect(plan.likelyFiles).toEqual(["src/ledger.ts"]);
  });

  it("excludes external symbols before filling read-first and likely-file slots, even on cached graphs", () => {
    const files = ["src/ledger.ts", "src/ledger (external).ts"];
    const graph = makeGraph(files);
    // Existing exports store the title as the path for these source-less symbols.
    for (let i = 0; i < 8; i++) {
      const label = `ledger.totals.${i} (external)`;
      graph.nodes.push({
        id: `external:${i}`, kind: "symbol", label, path: label,
        metadata: { scannerRelation: i % 2 ? "external_using" : "external_import" },
      });
    }
    const goal = "ledger totals";
    const plan = buildTaskVerificationPlan({ graph, goal, queryMode: "code" });
    expect(plan.likelyFiles.sort()).toEqual([...files].sort());
    for (const includeVerification of [true, false]) {
      const pack = buildGraphAgentContextPack(graph, { goal, includeVerification });
      expect(pack.readFirstNodes.map((node) => node.path).sort()).toEqual([...files].sort());
      if (includeVerification) expect(pack.taskVerification?.likelyFiles.slice().sort()).toEqual([...files].sort());
    }
    expect(graph.nodes).toHaveLength(10);
  });

  it("classifies docs and graph goals deterministically", () => {
    expect(classifyGoalTaskIntent("update architecture docs", "balanced")).toBe("docs");
    expect(classifyGoalTaskIntent("refresh graph export path", "balanced")).toBe("graph");
    expect(classifyGoalTaskIntent("fix backend login service", "code")).toBe("backend");
  });

  it("recommends graph checks for graph goals without inventing commands", () => {
    const graph = makeGraph(["package.json", "src/index.ts"]);
    const metadata = {
      packageScripts: {
        test: "vitest run",
        "verify:graph": "node scripts/verify-graph.js",
        "graph:check": "node scripts/graph-check.js",
      },
    };
    const verificationMap = buildVerificationMap(graph, metadata);
    const plan = buildTaskVerificationPlan({
      graph,
      goal: "verify graph export",
      queryMode: "balanced",
      metadata,
      verificationMap,
    });

    expect(plan.goalIntent).toBe("graph");
    expect(plan.verificationPlan.beforeEditing.some((command) => /graph|verify/i.test(command))).toBe(true);
    expectOnlyDiscoveredCommands(plan, verificationMap);
    expect(plan.verificationPlan.confidence).not.toBe("low");
  });

  it("recommends docs checks for documentation goals", () => {
    const graph = makeGraph(["README.md", "docs/architecture.md", "package.json"]);
    const metadata = {
      packageScripts: { "graph:docs:check": "node scripts/docs-check.js", test: "vitest run" },
      readmeText: "Run `npm run graph:docs:check` before editing docs.",
    };
    const verificationMap = buildVerificationMap(graph, metadata);
    const plan = buildTaskVerificationPlan({
      graph,
      goal: "fix broken architecture docs",
      queryMode: "docs",
      metadata,
      verificationMap,
      relevantDocPaths: ["docs/architecture.md", "README.md"],
    });

    expect(plan.goalIntent).toBe("docs");
    expect(plan.docsToCheck).toContain("docs/architecture.md");
    expect(plan.verificationPlan.beforeEditing.concat(plan.verificationPlan.afterEditing).some((command) => /docs:check/i.test(command))).toBe(true);
  });

  it("scopes backend goals toward matching test files and workspace hints", () => {
    const graph = makeGraph([
      "packages/backend/src/auth.ts",
      "packages/backend/tests/auth.test.ts",
      "package.json",
    ]);
    const metadata = {
      packageScripts: { test: "vitest run root" },
      workspacePackageScripts: {
        "packages/backend/package.json": { "test:unit": "vitest run src" },
      },
    };
    const verificationMap = buildVerificationMap(graph, metadata);
    const plan = buildTaskVerificationPlan({
      graph,
      goal: "fix backend auth redirect",
      queryMode: "code",
      metadata,
      verificationMap,
      readFirstPaths: ["packages/backend/src/auth.ts"],
    });

    expect(plan.goalIntent).toBe("backend");
    expect(plan.likelyFiles.some((path) => path.includes("packages/backend"))).toBe(true);
    expect(plan.likelyTests.some((path) => /test/i.test(path))).toBe(true);
    const workspaceTest = verificationMap.commands.find((entry) =>
      entry.command === "npm run test:unit"
      && entry.source.includes("packages/backend/package.json")
    );
    expect(workspaceTest).toBeDefined();
    expect(plan.verificationPlan.afterEditing).toContain("npm run test:unit");
    expectOnlyDiscoveredCommands(plan, verificationMap);
    expect(plan.unsupportedAssumptions.some((note) => note.includes("packages/backend"))).toBe(true);
  });

  it("does not invent workspace npm commands when only root scripts exist", () => {
    const graph = makeGraph(["packages/backend/src/auth.ts", "package.json"]);
    const metadata = {
      packageScripts: { test: "vitest run" },
    };
    const verificationMap = buildVerificationMap(graph, metadata);
    const plan = buildTaskVerificationPlan({
      graph,
      goal: "fix packages/backend auth redirect",
      queryMode: "code",
      metadata,
      verificationMap,
      readFirstPaths: ["packages/backend/src/auth.ts"],
    });

    expectNoInventedWorkspaceCommands(plan, "packages/backend");
    expectOnlyDiscoveredCommands(plan, verificationMap);
    expect(plan.unsupportedAssumptions).toContain(
      "A workspace-scoped npm command may be needed, but no discovered command was found."
    );
  });

  it("emits only verification-map commands across the full plan", () => {
    const graph = makeGraph(["package.json", "README.md", "src/index.ts"]);
    const metadata = {
      packageScripts: {
        build: "tsc --noEmit",
        test: "vitest run",
        lint: "eslint src",
        "verify:graph": "node scripts/verify-graph.js",
      },
      readmeText: "Run `npm run verify:graph` before editing.",
    };
    const verificationMap = buildVerificationMap(graph, metadata);
    const plan = buildTaskVerificationPlan({
      graph,
      goal: "fix login redirect bug",
      metadata,
      verificationMap,
    });

    expectOnlyDiscoveredCommands(plan, verificationMap);
    expect(plan.suggestedCommands.length).toBeGreaterThan(0);
  });

  it("prefers discovered workspace package scripts by source over root scripts", () => {
    const graph = makeGraph(["packages/backend/src/auth.ts", "package.json"]);
    const metadata = {
      packageScripts: { test: "vitest run root", lint: "eslint ." },
      workspacePackageScripts: {
        "packages/backend/package.json": { "test:unit": "vitest run backend" },
      },
    };
    const verificationMap = buildVerificationMap(graph, metadata);
    const workspaceTest = verificationMap.commands.find((entry) =>
      entry.command === "npm run test:unit"
      && entry.source.includes("packages/backend/package.json")
    );
    expect(workspaceTest).toBeDefined();

    const plan = buildTaskVerificationPlan({
      graph,
      goal: "fix backend auth redirect",
      metadata,
      verificationMap,
      readFirstPaths: ["packages/backend/src/auth.ts"],
    });

    expect(plan.verificationPlan.afterEditing).toContain("npm run test:unit");
    expect(plan.verificationPlan.afterEditing).not.toContain("npm run test");
    expectOnlyDiscoveredCommands(plan, verificationMap);
  });

  it("marks low-confidence plans when no commands are discovered", () => {
    const graph = makeGraph(["src/index.ts"]);
    const verificationMap = buildVerificationMap(graph, {});
    const plan = buildTaskVerificationPlan({
      graph,
      goal: "fix login",
      verificationMap,
    });

    expect(plan.verificationPlan.fallback.length).toBe(0);
    expect(plan.verificationPlan.confidence).toBe("low");
    expect(plan.riskNotes.some((note) => /No focused after-editing/i.test(note))).toBe(true);
  });
});

/** Neutral synthetic paths for context path-term hygiene (small fixtures, not the frozen pilot oracle). */
function pathGraph(paths: string[], extraNodes: UnifiedCodeGraphNode[] = []): UnifiedCodeGraph {
  const graph = makeGraph(paths);
  return { ...graph, nodes: [...graph.nodes, ...extraNodes] };
}

/** A controlled general-intent verification call: same read-first inputs, discovered commands only. */
function generalPlan(graph: UnifiedCodeGraph, goal: string | undefined, readFirstPaths: string[] = []) {
  return buildTaskVerificationPlan({
    graph,
    goal,
    readFirstPaths,
    verificationMap: buildVerificationMap(graph, {}),
    forcedGoalIntent: "general",
  });
}

describe("context path-term hygiene", () => {
  it("extracts path terms without function words or repeats and keeps explicit path and identifier chunks", () => {
    expect(extractContextPathTerms(undefined)).toEqual([]);
    expect(extractContextPathTerms("   ")).toEqual([]);
    expect(extractContextPathTerms("What is it about? And where are they?")).toEqual([]);
    expect(extractContextPathTerms("Where are THE collapse rules, and the collapse view?")).toEqual(["collapse", "rules", "view"]);
    expect(extractContextPathTerms("test cover run first show theme preview tests")).toEqual(
      ["test", "cover", "run", "first", "show", "theme", "preview", "tests"]
    );
    expect(extractContextPathTerms("fix src/from.ts and from")).toEqual(["fix", "src", "from"]);
    expect(extractContextPathTerms("Why does `from.ts` fail?")).toEqual(["from", "fail"]);
    expect(extractContextPathTerms("where is load_from_cache defined")).toEqual(["load", "from", "cache", "defined"]);
    expect(extractContextPathTerms("rename loadFromCache")).toEqual(["rename", "loadfromcache"]);
    expect(extractContextPathTerms("keep this and/or the theme")).toEqual(["keep", "theme"]);
  });

  it("gives no path credit for function words alone while content terms still select the relevant files", () => {
    const graph = pathGraph([
      "src/canvas/nodeCollapse.ts",
      "src/canvas/nodeCollapse.test.ts",
      "src/style/paletteTheme.ts",
      "src/style/paletteTheme.test.ts",
      "packages/shared/src/valueFormat.ts",
      "packages/shared/src/valueFormat.test.ts",
    ]);
    const plan = generalPlan(graph, "Where are the rules that collapse the hidden nodes, and which tests cover them?");
    // "the"/"them" no longer credit paletteTheme paths and "are" no longer credits packages/shared paths.
    expect(plan.likelyFiles).toEqual(["src/canvas/nodeCollapse.ts"]);
    expect(plan.likelyTests).toEqual(["src/canvas/nodeCollapse.test.ts"]);
  });

  it("does not multiply path credit for repeated words", () => {
    const graph = pathGraph(["src/a/viewPort.ts", "src/a/viewPort.test.ts", "src/z/collapseRules.ts", "src/z/collapseRules.test.ts"]);
    const once = generalPlan(graph, "view collapse");
    const repeated = generalPlan(graph, "view collapse collapse collapse");
    expect(once.likelyFiles).toEqual(["src/a/viewPort.ts", "src/z/collapseRules.ts"]);
    expect(repeated.likelyFiles).toEqual(once.likelyFiles);
    expect(repeated.likelyTests).toEqual(once.likelyTests);
  });

  it("keeps a meaningful term such as theme in a natural-language question", () => {
    const graph = pathGraph(["src/history/replayFrames.ts", "src/style/paletteTheme.ts", "src/style/paletteTheme.test.ts"]);
    const plan = generalPlan(graph, "How is the theme stored?");
    expect(plan.likelyFiles[0]).toBe("src/style/paletteTheme.ts");
    expect(plan.likelyTests[0]).toBe("src/style/paletteTheme.test.ts");
  });

  it("finds a replay/report test from a natural-language question without crediting an unrelated test (no graph edges used)", () => {
    const graph = pathGraph([
      "src/history/replayFrames.ts",
      "src/history/reportReplay.test.ts",
      "src/style/paletteTheme.ts",
      "src/style/paletteTheme.test.ts",
    ]);
    const plan = generalPlan(graph, "Which tests check the replay against the saved report?");
    expect(plan.likelyTests).toEqual(["src/history/reportReplay.test.ts"]);
    expect(plan.likelyFiles).toEqual(["src/history/replayFrames.ts"]);
  });

  it("keeps explicit path, filename and identifier lookups, including a function-word basename", () => {
    const files = pathGraph(["src/alpha.ts", "src/from.ts", "src/other.ts"]);
    expect(generalPlan(files, "update src/from.ts").likelyFiles[0]).toBe("src/from.ts");
    expect(generalPlan(files, "Why does from.ts fail?").likelyFiles).toEqual(["src/from.ts"]);
    const snake = pathGraph(["src/load_cache.ts", "src/load_from_cache.ts"]);
    expect(generalPlan(snake, "where is load_from_cache defined?").likelyFiles).toEqual(["src/load_from_cache.ts", "src/load_cache.ts"]);
    const camel = pathGraph(["src/aaa.ts", "src/loadFromCache.ts"]);
    expect(generalPlan(camel, "rename loadFromCache").likelyFiles).toEqual(["src/loadFromCache.ts"]);
  });

  it("handles empty and function-word-only goals deterministically through the documented empty-term fallback", () => {
    const graph = pathGraph(["src/core/engine.ts", "src/core/engine.test.ts", "src/style/paletteTheme.ts"]);
    const verificationMap = buildVerificationMap(graph, {});
    const none = generalPlan(graph, undefined);
    expect(none.likelyFiles).toEqual(["src/core/engine.ts", "src/style/paletteTheme.ts"]);
    expect(none.likelyTests).toEqual(["src/core/engine.test.ts"]);
    for (const goal of ["", "   ", "What is it about?", "Where are they, and why?"]) {
      const plan = generalPlan(graph, goal);
      expect(plan.likelyFiles, goal).toEqual(none.likelyFiles);
      expect(plan.likelyTests, goal).toEqual(none.likelyTests);
      expect(generalPlan(graph, goal), goal).toEqual(plan);
      expectOnlyDiscoveredCommands(plan, verificationMap);
    }
  });

  it("keeps stable path tie order, repeat and permutation determinism, and one likely-file path per file", () => {
    const symbols: UnifiedCodeGraphNode[] = Array.from({ length: 6 }, (_, index) => ({
      id: `sym:collapse${index}`,
      kind: "symbol",
      label: `collapseStep${index} (function)`,
      path: "src/canvas/nodeCollapse.ts",
    }));
    const paths = ["src/c/collapseC.ts", "src/a/collapseA.ts", "src/canvas/nodeCollapse.ts", "src/b/collapseB.ts"];
    const graph = pathGraph(paths, symbols);
    const goal = "the collapse behaviour";
    const first = generalPlan(graph, goal);
    expect(first.likelyFiles).toEqual([...paths].sort((left, right) => left.localeCompare(right)));
    expect(first.likelyFiles.filter((path) => path === "src/canvas/nodeCollapse.ts")).toHaveLength(1);
    expect(generalPlan(graph, goal)).toEqual(first);
    expect(generalPlan({ ...graph, nodes: [...graph.nodes].reverse() }, goal)).toEqual(first);
  });
});

describe("context path-term hygiene: explicit filenames and rooted paths", () => {
  it("keeps function-word stems of ordinary filenames whatever their suffix", () => {
    expect(extractContextPathTerms("from.txt")).toEqual(["from", "txt"]);
    expect(extractContextPathTerms("Why does (from.txt) fail?")).toEqual(["from", "txt", "fail"]);
    expect(extractContextPathTerms("Where is about.csv, and why?")).toEqual(["about", "csv"]);
    expect(extractContextPathTerms("from where, then from.txt")).toEqual(["from", "txt"]);
  });

  it("keeps function-word components of clearly rooted Windows, UNC and POSIX paths", () => {
    expect(extractContextPathTerms("open C:\\from\\where")).toEqual(["open", "from", "where"]);
    expect(extractContextPathTerms("open D:/from/where")).toEqual(["open", "from", "where"]);
    expect(extractContextPathTerms("open \\\\there\\from\\where")).toEqual(["open", "there", "from", "where"]);
    expect(extractContextPathTerms("open /from/where")).toEqual(["open", "from", "where"]);
    expect(extractContextPathTerms("See '/from/where'. Then `C:\\from\\about`!")).toEqual(["see", "from", "where", "about"]);
  });

  it("leaves relative and prose slash phrases, known-extension filenames and wrapped identifiers as before", () => {
    expect(extractContextPathTerms("from/where and/or")).toEqual([]);
    expect(extractContextPathTerms("What is it about?")).toEqual([]);
    expect(extractContextPathTerms("fix src/from.ts and from")).toEqual(["fix", "src", "from"]);
    expect(extractContextPathTerms("Check (`from.ts`), then load_from_cache.")).toEqual(["check", "from", "load", "cache"]);
    expect(extractContextPathTerms("rename loadFromCache")).toEqual(["rename", "loadfromcache"]);
  });

  it("ranks a named file or rooted path above an alphabetically earlier distractor through its function-word terms", () => {
    const text = pathGraph(["src/aaa.txt", "src/from.txt"]);
    expect(generalPlan(text, "from.txt").likelyFiles).toEqual(["src/from.txt", "src/aaa.txt"]);
    expect(generalPlan(text, "Why does (from.txt) fail?").likelyFiles[0]).toBe("src/from.txt");
    const csv = pathGraph(["src/aaa.csv", "src/about.csv"]);
    expect(generalPlan(csv, "Where is about.csv, and why?").likelyFiles).toEqual(["src/about.csv", "src/aaa.csv"]);
    const rooted = pathGraph(["src/aaa/index.ts", "src/from/where/index.ts"]);
    for (const goal of ["C:\\from\\where", "D:/from/where", "\\\\there\\from\\where", "/from/where"]) {
      expect(generalPlan(rooted, goal).likelyFiles[0], goal).toBe("src/from/where/index.ts");
    }
  });

  it("keeps relative function-word slash phrases on the documented empty-term fallback", () => {
    const rooted = pathGraph(["src/aaa/index.ts", "src/from/where/index.ts"]);
    const none = generalPlan(rooted, undefined);
    expect(none.likelyFiles).toEqual(["src/aaa/index.ts", "src/from/where/index.ts"]);
    for (const goal of ["from/where", "from/where and/or", "What is it about?"]) {
      expect(generalPlan(rooted, goal).likelyFiles, goal).toEqual(none.likelyFiles);
    }
    const known = pathGraph(["src/alpha.ts", "src/from.ts"]);
    expect(generalPlan(known, "Why does from.ts fail?").likelyFiles).toEqual(["src/from.ts"]);
  });
});
