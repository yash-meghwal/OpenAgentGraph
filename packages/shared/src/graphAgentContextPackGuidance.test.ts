/**
 * Read-first composition in goal-driven context packs. A supplied goal is matched with the context seed policy: the whole
 * graph unless the caller chose a lens, and cleaned lexical terms (no function words, repeats or stray short words). When
 * that produces seeds, read-first is those seeds plus the intent boosts; a missing or blank goal, or a goal without seeds,
 * keeps the previous orientation fallback. Expected IDs below are written out independently; the query resolver is also
 * called with explicitly listed terms to show which nodes really are seeds. Fixtures are neutral synthetic graphs.
 *
 * Two resolver roles are kept apart. A goal pack opts into context-weighted matching with file-diverse selection, so its
 * composition is compared with `weightedContextSeeds` and with literal orders derived by hand from graphContextTermMatch.ts
 * (weight = round(5 * (1 + ln((N + 1) / (df + 1)))) over N distinct files; name x2, directory x1; then the unchanged mode
 * adjustments, e.g. code surfaces +20; ties by label, then path and ID). `contextSeeds` is the resolver's default
 * (substring) scorer: the pack's own seeds without a goal, and for goal packs only a legacy reference.
 */
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphNode } from "./codeGraph.js";
import {
  buildGraphAgentContextPack,
  GraphContextBudgetError,
  renderGraphAgentContextMarkdown,
  type GraphAgentContextPack,
  type GraphAgentContextPackOptions,
} from "./graphAgentContextPack.js";
import { recommendPrimaryGraphLens } from "./graphLenses.js";
import { queryUnifiedCodeGraph } from "./graphQueryEngine.js";
import { isGraphCodeSurfaceKind, isGraphDocSurfaceKind, type GraphQueryIntentMode } from "./graphQueryIntent.js";
import { getStartGuidanceReadFirstNodes, rankStartGuidanceNodes } from "./graphStartGuidance.js";

/** The builder's focus query when no goal is given. */
const DEFAULT_FOCUS_QUERY = "entrypoint main service controller";
const MARKDOWN_OPTIONS = { renderForBudget: renderGraphAgentContextMarkdown, budgetRepresentation: "Markdown" };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function codeFile(id: string, path: string): UnifiedCodeGraphNode {
  return { id, kind: "code_file", label: path.split("/").pop()!, path };
}

/** Six unrelated class-like hubs and their files: they lead start guidance and share no term with the goals below. */
const STARTERS = [
  ["orbit", "OrbitController"], ["nebula", "NebulaService"], ["quasar", "QuasarAdapter"],
  ["pulsar", "PulsarManager"], ["comet", "CometProvider"], ["meteor", "MeteorRepository"],
] as const;
const STARTER_IDS = STARTERS.flatMap(([name]) => [`sym:${name}`, `file:${name}`]);

function starterNodes(): UnifiedCodeGraphNode[] {
  return STARTERS.flatMap(([name, label]): UnifiedCodeGraphNode[] => [
    { id: `sym:${name}`, kind: "symbol", label, path: `src/${name}/${label}.ts`, metadata: { scannerSymbolKind: "class" } },
    codeFile(`file:${name}`, `src/${name}/${label}.ts`),
  ]);
}

const LEDGER_FILE = "file:ledger-rounding";
const LEDGER_SYMBOL = "sym:round-ledger-totals";
const LEDGER_DOC = "doc:ledger-rounding";
const LEDGER_SECTION = "docsec:ledger-rounding-rules";
const LEDGER_TEST_FILE = "file:ledger-rounding-test";
const LEDGER_TEST_SYMBOL = "sym:test-round-ledger-totals";

function ledgerNodes(): UnifiedCodeGraphNode[] {
  return [
    codeFile(LEDGER_FILE, "src/ledger/rounding.ts"),
    { id: LEDGER_SYMBOL, kind: "symbol", label: "roundLedgerTotals", path: "src/ledger/rounding.ts" },
  ];
}

function ledgerDocNodes(): UnifiedCodeGraphNode[] {
  return [
    { id: LEDGER_DOC, kind: "doc_file", label: "ledger-rounding.md", path: "docs/ledger-rounding.md" },
    { id: LEDGER_SECTION, kind: "doc_section", label: "Ledger rounding rules", path: "docs/ledger-rounding.md" },
  ];
}

/** A test file and test symbol for the ledger code: the only lens members, so the recommended lens is `tests`. */
function ledgerTestNodes(): UnifiedCodeGraphNode[] {
  return [
    codeFile(LEDGER_TEST_FILE, "tests/ledger/rounding.test.ts"),
    { id: LEDGER_TEST_SYMBOL, kind: "symbol", label: "testRoundLedgerTotals", path: "tests/ledger/rounding.test.ts" },
  ];
}

/** Frozen graph without edges, so start guidance has no degree signal and every tie is resolved by path or label. */
function graphOf(nodes: UnifiedCodeGraphNode[], workspaceRoot = "/workspace"): UnifiedCodeGraph {
  return deepFreeze({
    schemaVersion: "1", workspaceRoot, generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], nodes, edges: [], diagnostics: [],
  });
}

const ledgerGraph = () => graphOf([...ledgerNodes(), ...starterNodes()]);
const ledgerDocsGraph = () => graphOf([...ledgerNodes(), ...ledgerDocNodes(), ...starterNodes()]);
const ledgerTestsGraph = (root?: string) => graphOf([...ledgerNodes(), ...ledgerTestNodes(), ...starterNodes()], root);
/** Files whose names contain function-word substrings: "the" (paletteTheme), "me" (meterGauge), "to"/"it" (toggleSwitch). */
const wordGraph = () => graphOf([
  codeFile("file:collapse", "src/layout/collapseRules.ts"), codeFile("file:palette", "src/style/paletteTheme.ts"),
  codeFile("file:meter", "src/core/meterGauge.ts"), codeFile("file:toggle", "src/core/toggleSwitch.ts"), ...starterNodes(),
]);

function build(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions) {
  return buildGraphAgentContextPack(graph, { budget: 1_000_000, ...options });
}

const ids = (pack: GraphAgentContextPack) => pack.readFirstNodes.map((node) => node.id);
const paths = (pack: GraphAgentContextPack) => pack.readFirstNodes.map((node) => node.path);

function uniqueIds(values: string[]) {
  return [...new Set(values)];
}

/**
 * Seeds of the query resolver's default (substring) scorer for the pack's emitted goal, mode and lens, with the context seed
 * terms written out by the test (independent of the policy implementation). Without a goal: the default focus query and
 * tokenizer, which is what a goal-less pack uses. For a goal pack this is only a legacy reference: goal packs opt into
 * context-weighted matching (see weightedContextSeeds).
 */
function contextSeeds(graph: UnifiedCodeGraph, pack: GraphAgentContextPack, terms?: string[]) {
  if (pack.goal) expect(terms, "a goal pack needs its explicitly listed context terms").toBeDefined();
  return queryUnifiedCodeGraph(graph, pack.goal ?? DEFAULT_FOCUS_QUERY, {
    budget: 16,
    intentMode: pack.queryIntent!.requestedMode,
    lens: pack.lens,
    ...(pack.goal ? { seedTerms: terms } : {}),
  });
}

/**
 * Seeds of the query resolver as a goal pack calls it: its goal, mode and lens, the explicitly listed context seed terms,
 * file-diverse selection and context-weighted matching. Literal hand-derived orders are asserted beside it, so this call is
 * never the only oracle.
 */
function weightedContextSeeds(graph: UnifiedCodeGraph, pack: GraphAgentContextPack, terms: string[]) {
  expect(pack.goal, "weighted context seeds belong to a goal pack").toBeDefined();
  return queryUnifiedCodeGraph(graph, pack.goal!, {
    budget: 16,
    intentMode: pack.queryIntent!.requestedMode,
    lens: pack.lens,
    seedTerms: terms,
    seedSelection: "file-diverse",
    seedScoring: "context-weighted",
  });
}

/** Read-first order for a node list in each mode: code and docs regroup by surface, balanced keeps the given order. */
function orderForMode(mode: GraphQueryIntentMode, nodes: Array<Pick<UnifiedCodeGraphNode, "id" | "kind">>) {
  if (mode === "balanced") return uniqueIds(nodes.map((node) => node.id));
  const docs = nodes.filter((node) => isGraphDocSurfaceKind(node.kind));
  const code = nodes.filter((node) => isGraphCodeSurfaceKind(node.kind));
  const other = nodes.filter((node) => !isGraphDocSurfaceKind(node.kind) && !isGraphCodeSurfaceKind(node.kind));
  return uniqueIds((mode === "docs" ? [...docs, ...code, ...other] : [...code, ...docs, ...other]).map((node) => node.id));
}

/**
 * The orientation composition, rebuilt from public helpers: the given seeds (or the six-node orientation fallback when
 * there are none) and twelve start-guidance entries; balanced mode puts guidance first; capped at 12.
 */
function orientationIds(graph: UnifiedCodeGraph, mode: GraphQueryIntentMode, seeds: UnifiedCodeGraphNode[]) {
  const seedNodes = seeds.length > 0 ? seeds : rankStartGuidanceNodes(graph.nodes, { queryMode: mode }).slice(0, 6);
  const guidance = getStartGuidanceReadFirstNodes(graph, 12, { queryMode: mode });
  return orderForMode(mode, mode === "balanced" ? [...guidance, ...seedNodes] : [...seedNodes, ...guidance]).slice(0, 12);
}

/** The "## Read first" entries of the rendered Markdown. */
function markdownReadFirstLines(pack: GraphAgentContextPack) {
  return renderGraphAgentContextMarkdown(pack).split("\n## Read first\n")[1]!.split("\n\n")[0]!.split("\n");
}

describe("a supplied goal with query seeds: read-first is composed from those seeds only", () => {
  const GOAL = "Fix rounding of ledger totals";
  const TERMS = ["fix", "rounding", "ledger", "totals"];

  it("setup: the goal's context seeds are the two ledger nodes; the unrelated starters lead start guidance", () => {
    const graph = ledgerGraph();
    expect(recommendPrimaryGraphLens(graph)).toBe("all");
    const seeds = queryUnifiedCodeGraph(graph, GOAL, { budget: 16, intentMode: "code", lens: "all", seedTerms: TERMS }).seeds.map((node) => node.id);
    const guidance = getStartGuidanceReadFirstNodes(graph, 12, { queryMode: "code" }).map((node) => node.id);
    console.info(`[start-guidance setup] seeds=${JSON.stringify(seeds)} guidance=${JSON.stringify(guidance)}`);
    expect(seeds).toEqual([LEDGER_SYMBOL, LEDGER_FILE]);
    expect(guidance).toHaveLength(12);
    expect(guidance.slice(0, 6)).toEqual(["sym:orbit", "sym:comet", "sym:meteor", "sym:nebula", "sym:pulsar", "sym:quasar"]);
    // Eleven of the twelve guidance entries are guidance-only for this goal (the ledger symbol is also a seed).
    expect(guidance.filter((id) => !seeds.includes(id))).toHaveLength(11);
  });

  it("keeps the relevant seeds and leaves out guidance-only starter nodes (untrimmed, large budget)", () => {
    const graph = ledgerGraph();
    const pack = build(graph, { goal: GOAL, intent: "general" });
    expect(pack.lens).toBe("all");
    expect(pack.truncatedPaths).toBeUndefined();
    expect(ids(pack)).toEqual([LEDGER_SYMBOL, LEDGER_FILE]);
    for (const id of STARTER_IDS) expect(ids(pack), id).not.toContain(id);
    // The orientation composition would have filled the cap with ten guidance-only starters after the two seeds.
    const seeds = weightedContextSeeds(graph, pack, TERMS).seeds;
    expect(seeds.map((node) => node.id)).toEqual([LEDGER_SYMBOL, LEDGER_FILE]);
    expect(orientationIds(graph, "code", seeds)).toHaveLength(12);
  });

  it("a single matched seed is enough: spare slots are not filled with unrelated guidance", () => {
    const graph = ledgerGraph();
    const pack = build(graph, { goal: "Update roundLedgerTotals", intent: "general" });
    const terms = ["update", "roundledgertotals"];
    // Weighted: only the symbol's label holds the whole identifier; "update" is in no file. The legacy scorer agrees.
    expect(weightedContextSeeds(graph, pack, terms).seeds.map((node) => node.id)).toEqual([LEDGER_SYMBOL]);
    expect(contextSeeds(graph, pack, terms).seeds.map((node) => node.id)).toEqual([LEDGER_SYMBOL]);
    expect(ids(pack)).toEqual([LEDGER_SYMBOL]);
  });

  it("keeps several legitimate seeds once each, including one that also leads guidance and two projections of one path", () => {
    const graph = ledgerGraph();
    const pack = build(graph, { goal: "Change OrbitController with roundLedgerTotals", intent: "general" });
    const terms = ["change", "orbitcontroller", "roundledgertotals"];
    // Legacy reference (substring, term lengths): roundledgertotals (17) ranks above orbitcontroller (15).
    const legacy = contextSeeds(graph, pack, terms).seeds.map((node) => node.id);
    expect([...legacy].sort()).toEqual(["file:orbit", "sym:orbit", LEDGER_SYMBOL]);
    expect(legacy).toEqual([LEDGER_SYMBOL, "sym:orbit", "file:orbit"]);
    // Weighted (N = 7 files): each identifier occurs in one file, weight 12, name x2 = 24 (+20 code) for the orbit symbol,
    // the orbit file stem and the ledger symbol; "change" occurs nowhere. Equal scores order by label:
    // OrbitController < OrbitController.ts < roundLedgerTotals. File-diverse selection keeps all three in rank order.
    const seeds = weightedContextSeeds(graph, pack, terms).seeds.map((node) => node.id);
    expect(seeds).toEqual(["sym:orbit", "file:orbit", LEDGER_SYMBOL]);
    expect(getStartGuidanceReadFirstNodes(graph, 1, { queryMode: "code" })[0]?.id).toBe("sym:orbit");
    expect(ids(pack)).toEqual(["sym:orbit", "file:orbit", LEDGER_SYMBOL]);
    expect(ids(pack)).toEqual(seeds);
    expect(new Set(ids(pack)).size).toBe(ids(pack).length);
    const projections = pack.readFirstNodes.filter((node) => node.path === "src/orbit/OrbitController.ts");
    expect(projections.map((node) => node.kind).sort()).toEqual(["code_file", "symbol"]);
    for (const id of STARTER_IDS.filter((starter) => !seeds.includes(starter))) expect(ids(pack), id).not.toContain(id);
  });

  it("treats an orientation-sounding goal as a query of its meaningful terms (no phrase classification, no 'me' matches)", () => {
    const graph = ledgerGraph();
    const pack = build(graph, { goal: "Where should I start? Orient me around ledger rounding.", intent: "general" });
    const terms = ["start", "orient", "around", "ledger", "rounding"];
    // Legacy reference (substring scorer).
    expect(contextSeeds(graph, pack, terms).seeds.map((node) => node.id)).toEqual([LEDGER_FILE, LEDGER_SYMBOL]);
    // Weighted (N = 7, ledger and rounding each in one file: weight 12): the symbol has ledger in its label and rounding as its
    // file stem, both names (24 + 24 + 20 = 68); the file has the rounding stem (24) and the ledger directory (12): 56.
    const seeds = weightedContextSeeds(graph, pack, terms).seeds;
    expect(seeds.map((node) => node.id)).toEqual([LEDGER_SYMBOL, LEDGER_FILE]);
    // The previous tokenizer also matched "me" inside CometProvider and MeteorRepository; those weak seeds are gone.
    expect(ids(pack)).toEqual([LEDGER_SYMBOL, LEDGER_FILE]);
    expect(ids(pack)).toEqual(seeds.map((node) => node.id));
    for (const id of STARTER_IDS) expect(ids(pack), id).not.toContain(id);
  });
});

describe("missing, blank or unmatched goals keep the previous orientation fallback", () => {
  const EXPECTED_WITHOUT_GOAL: Record<"general" | "auto", string[]> = {
    // Code mode: the default focus query's four seeds, then guidance in order, de-duplicated, capped at 12.
    general: ["sym:orbit", "file:orbit", "sym:nebula", "file:nebula", "sym:comet", "sym:meteor", "sym:pulsar", "sym:quasar",
      "file:comet", LEDGER_SYMBOL, "file:meteor", "file:pulsar"],
    // Balanced mode: guidance first, which already holds the default seeds.
    auto: ["sym:orbit", "sym:comet", "sym:meteor", "sym:nebula", "sym:pulsar", "sym:quasar", "file:orbit", "file:comet",
      LEDGER_SYMBOL, "file:meteor", "file:nebula", "file:pulsar"],
  };

  for (const intent of ["general", "auto"] as const) {
    it(`missing, empty and whitespace-only goals keep the previous order and limit though the default query finds seeds (${intent})`, () => {
      const graph = ledgerGraph();
      const packs = [undefined, "", "   "].map((goal) => build(graph, { goal, intent }));
      for (const pack of packs) {
        expect(pack.goal).toBeUndefined();
        const defaultSeeds = contextSeeds(graph, pack).seeds;
        expect(defaultSeeds.length).toBeGreaterThan(0);
        expect(ids(pack)).toEqual(orientationIds(graph, pack.queryIntent!.requestedMode, defaultSeeds));
        expect(ids(pack)).toEqual(EXPECTED_WITHOUT_GOAL[intent]);
        expect(ids(pack).filter((id) => !defaultSeeds.some((node) => node.id === id)).length).toBeGreaterThan(0);
      }
    });
  }

  it("a nonempty goal whose query has no seeds keeps the six-node fallback plus further guidance", () => {
    const graph = ledgerGraph();
    const goal = "Investigate zeppelin quorum drift";
    const pack = build(graph, { goal, intent: "general" });
    expect(pack.goal).toBe(goal);
    expect(pack.lens).toBe("all");
    const terms = ["investigate", "zeppelin", "quorum", "drift"];
    expect(contextSeeds(graph, pack, terms).seeds).toEqual([]);
    const result = weightedContextSeeds(graph, pack, terms);
    expect(result.seeds).toEqual([]);
    expect(pack.queryIntent).toEqual(result.intent);
    expect(ids(pack)).toEqual(orientationIds(graph, "code", []));
    const fallbackSeeds = rankStartGuidanceNodes(graph.nodes, { queryMode: "code" }).slice(0, 6).map((node) => node.id);
    expect(ids(pack).slice(0, 6)).toEqual(fallbackSeeds);
    expect(ids(pack).slice(6)).toEqual(["file:orbit", "file:comet", LEDGER_SYMBOL, "file:meteor", "file:nebula", "file:pulsar"]);
  });

  it("an empty graph gives an empty read-first list with or without a goal, without inventing a match or throwing", () => {
    const graph = graphOf([]);
    for (const goal of [undefined, "Fix rounding of ledger totals"]) {
      for (const markdown of [false, true]) {
        const pack = build(graph, { goal, intent: "general", includeVerification: true, ...(markdown ? MARKDOWN_OPTIONS : {}) });
        expect(pack.readFirstNodes).toEqual([]);
        expect(pack.queryIntent?.codeResultCount ?? 0).toBe(0);
        expect(markdownReadFirstLines(pack)).toEqual(["- No read-first nodes available."]);
      }
    }
  });
});

describe("query modes keep their own seed ordering", () => {
  const GOAL = "ledger rounding";
  /**
   * Weighted, N = 8 files; ledger and rounding each occur in two (src/ledger/rounding.ts, docs/ledger-rounding.md): weight 10.
   * Base scores: symbol 40 (ledger label, rounding stem), file 30 (rounding stem 20, ledger directory 10), section 40 (label),
   * doc file 40 (stem). Code: code +20, docs -30 -> 60, 50, 10, 10. Docs: docs +40 +25, code +5 -> 45, 35, 105, 105.
   * Balanced (ambiguous shape): code +12, docs +10 -10, keyword-only -6 each -> 46, 36, 34, 34. Ties: "Ledger rounding rules"
   * before "ledger-rounding.md". The pack then groups code/docs surfaces by mode (balanced keeps the seed order).
   */
  const EXPECTED: Record<GraphQueryIntentMode, string[]> = {
    code: [LEDGER_SYMBOL, LEDGER_FILE, LEDGER_SECTION, LEDGER_DOC],
    docs: [LEDGER_SECTION, LEDGER_DOC, LEDGER_SYMBOL, LEDGER_FILE],
    balanced: [LEDGER_SYMBOL, LEDGER_FILE, LEDGER_SECTION, LEDGER_DOC],
  };

  for (const mode of ["code", "docs", "balanced"] as const) {
    it(`${mode} mode orders the goal's own seeds by its rule, adds no guidance entries and keeps the matching docs`, () => {
      const graph = ledgerDocsGraph();
      const pack = build(graph, { goal: GOAL, queryMode: mode });
      expect(pack.queryIntent?.requestedMode).toBe(mode);
      // Legacy reference: the substring scorer finds the same four nodes.
      expect(contextSeeds(graph, pack, ["ledger", "rounding"]).seeds.map((node) => node.id).sort()).toEqual([...EXPECTED[mode]].sort());
      const seeds = weightedContextSeeds(graph, pack, ["ledger", "rounding"]).seeds;
      console.info(`[start-guidance ${mode}] seeds=${JSON.stringify(seeds.map((node) => node.id))} readFirst=${JSON.stringify(ids(pack))}`);
      expect(ids(pack)).toEqual(orderForMode(mode, seeds));
      expect(ids(pack)).toEqual(EXPECTED[mode]);
      for (const id of STARTER_IDS) expect(ids(pack), id).not.toContain(id);
      const first = pack.readFirstNodes[0]!.kind as UnifiedCodeGraphNode["kind"];
      if (mode === "code") expect(isGraphCodeSurfaceKind(first)).toBe(true);
      if (mode === "docs") expect(isGraphDocSurfaceKind(first)).toBe(true);
      expect(pack.relevantDocs.map((doc) => doc.path)).toContain("docs/ledger-rounding.md");
    });
  }
});

const SHELL = { preload: "src/shell/preload.ts", bridge: "src/shell/ipc-bridge.ts", test: "tests/shell/preload.security.test.ts" };
const SHELL_CRITICAL = [SHELL.bridge, SHELL.preload, SHELL.test].sort();
const BOOST_GOAL = "Tighten preload bridge checks";
const BOOST_TERMS = ["tighten", "preload", "bridge", "checks"];

/** The only test-path file makes the recommended lens `tests`; the two sources match the security path patterns. */
function shellGraph(): UnifiedCodeGraph {
  return graphOf([
    codeFile("file:shell-preload", SHELL.preload),
    codeFile("file:shell-ipc-bridge", SHELL.bridge),
    codeFile("file:shell-preload-test", SHELL.test),
    ...starterNodes(),
  ]);
}

function attempt(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions) {
  try {
    return { pack: buildGraphAgentContextPack(graph, options) } as const;
  } catch (error) {
    return { error: error as GraphContextBudgetError } as const;
  }
}

/** The fixed point from the fully trimmed size (the rendering embeds the budget value), then descend to the strict boundary. */
function strictBoundary(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions) {
  const probe = attempt(graph, { ...options, budget: 100 });
  expect("error" in probe, "budget 100 must be insufficient").toBe(true);
  let candidate = (probe as { error: GraphContextBudgetError }).error.measuredSize;
  for (let step = 0; step < 4; step += 1) {
    const outcome = attempt(graph, { ...options, budget: candidate });
    if ("pack" in outcome) break;
    candidate = outcome.error.measuredSize;
  }
  for (let step = 0; step < 3000; step += 1) {
    if ("error" in attempt(graph, { ...options, budget: candidate - 1 })) return candidate;
    candidate -= 1;
  }
  throw new Error("no strict boundary found");
}

function actionableFromJson(document: string) {
  const parsed = JSON.parse(document) as GraphAgentContextPack;
  return new Set([
    ...parsed.readFirstNodes.map((node) => node.path ?? ""),
    ...(parsed.taskVerification?.likelyFiles ?? []),
    ...(parsed.taskVerification?.likelyTests ?? []),
  ].filter(Boolean));
}

function actionableFromMarkdown(document: string) {
  const found = [...document.matchAll(/^- \[[^\]\n]+\] [^\n]*\(`([^`\n]+)`\) — `[^`\n]+`$/gm)].map((match) => match[1]!);
  const likely = document.split("\n### Likely files and tests\n")[1]?.split("\n\n")[0] ?? "";
  found.push(...[...likely.matchAll(/^- (?:test: )?`([^`\n]+)`$/gm)].map((match) => match[1]!));
  return new Set(found);
}

describe("intent path boosts and critical paths still apply after the composition", () => {
  it("security, tests and code intents prepend their boosted critical paths; guidance-only starters are absent", () => {
    const graph = shellGraph();
    expect(recommendPrimaryGraphLens(graph)).toBe("tests");
    for (const intent of ["security", "tests", "code"] as const) {
      const pack = build(graph, { goal: BOOST_GOAL, intent, includeVerification: true });
      // A goal's context scope is all, not the recommended tests lens: both sources are seeds too.
      expect(pack.lens, intent).toBe("all");
      // Legacy reference (substring scorer).
      expect(contextSeeds(graph, pack, BOOST_TERMS).seeds.map((node) => node.id), intent)
        .toEqual(["file:shell-preload-test", "file:shell-preload", "file:shell-ipc-bridge"]);
      // Weighted (N = 9 files; preload in two, weight 11; bridge in one, weight 13; tighten and checks in none), code mode:
      // ipc-bridge 26 + 20 = 46, then the two preload files 22 + 20 = 42, preload.security.test.ts before preload.ts by label.
      // Read-first below is led by the intent's boosted critical paths instead.
      expect(weightedContextSeeds(graph, pack, BOOST_TERMS).seeds.map((node) => node.id), intent)
        .toEqual(["file:shell-ipc-bridge", "file:shell-preload-test", "file:shell-preload"]);
      expect(ids(pack), intent).toEqual(["file:shell-preload-test", "file:shell-preload", "file:shell-ipc-bridge"]);
      expect([...(pack.reservedCriticalPaths ?? [])].sort(), intent).toEqual(SHELL_CRITICAL);
      for (const id of STARTER_IDS) expect(ids(pack), `${intent} ${id}`).not.toContain(id);
    }
  });

  for (const markdown of [false, true]) {
    const format = markdown ? "Markdown" : "compact JSON";
    it(`boosted critical paths stay actionable at the strict boundary and one character short fails (${format})`, () => {
      const graph = shellGraph();
      const options: GraphAgentContextPackOptions = {
        goal: BOOST_GOAL, intent: "security", includeVerification: true, ...(markdown ? MARKDOWN_OPTIONS : {}),
      };
      const untrimmed = build(graph, options);
      expect([...(untrimmed.reservedCriticalPaths ?? [])].sort()).toEqual(SHELL_CRITICAL);
      const render = (pack: GraphAgentContextPack) => (markdown ? renderGraphAgentContextMarkdown(pack) : JSON.stringify(pack));

      const minimum = strictBoundary(graph, options);
      expect(render(untrimmed).length, "the boundary is a real constraint").toBeGreaterThan(minimum);
      const fits = attempt(graph, { ...options, budget: minimum });
      expect("pack" in fits).toBe(true);
      const pack = (fits as { pack: GraphAgentContextPack }).pack;
      const rendered = render(pack);
      expect(rendered.length).toBeLessThanOrEqual(minimum);
      const actionable = markdown ? actionableFromMarkdown(rendered) : actionableFromJson(rendered);
      for (const path of SHELL_CRITICAL) expect(actionable.has(path), `${path} actionable in ${format}`).toBe(true);
      expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).not.toContain("critical_path_truncated");

      const short = attempt(graph, { ...options, budget: minimum - 1 });
      expect("error" in short).toBe(true);
      expect((short as { error: Error }).error).toBeInstanceOf(GraphContextBudgetError);
    });
  }
});

describe("context seed scope and terms", () => {
  const SCOPE_GOAL = "Fix roundLedgerTotals and its test";

  it("an implicit goal scope reaches the named src implementation although the recommended lens is tests (JSON and Markdown)", () => {
    const graph = ledgerTestsGraph();
    expect(recommendPrimaryGraphLens(graph)).toBe("tests");
    const pack = build(graph, { goal: SCOPE_GOAL, intent: "general" });
    expect(pack.lens).toBe("all");
    expect(pack.workspaceSummary.nodeCount).toBe(graph.nodes.length);
    expect(pack.queryEntryPoints.queryHint).toContain("--lens all");
    expect(pack.suggestedQueries).not.toContain("tests entrypoints");
    // Legacy reference (substring scorer).
    expect(contextSeeds(graph, pack, ["fix", "roundledgertotals", "test"]).seeds.map((node) => node.id))
      .toEqual([LEDGER_TEST_SYMBOL, LEDGER_SYMBOL, LEDGER_TEST_FILE]);
    // Weighted (N = 8 files; roundledgertotals and test each in one file, weight 13, both as names): the ledger symbol, the
    // test file (stem rounding.test) and the test symbol all score 26 + 20 = 46; by label rounding.test.ts <
    // roundLedgerTotals < testRoundLedgerTotals. File-diverse: both test-file nodes stay (three candidates, five slots).
    expect(weightedContextSeeds(graph, pack, ["fix", "roundledgertotals", "test"]).seeds.map((node) => node.id))
      .toEqual([LEDGER_TEST_FILE, LEDGER_SYMBOL, LEDGER_TEST_SYMBOL]);
    expect(ids(pack)).toEqual([LEDGER_TEST_FILE, LEDGER_SYMBOL, LEDGER_TEST_SYMBOL]);
    expect(paths(pack)).toEqual(["tests/ledger/rounding.test.ts", "src/ledger/rounding.ts", "tests/ledger/rounding.test.ts"]);
    for (const id of STARTER_IDS) expect(ids(pack), id).not.toContain(id);
    const markdown = renderGraphAgentContextMarkdown(pack);
    expect(markdown).toContain("Lens: `all`");
    expect(markdownReadFirstLines(pack).join("\n")).toContain("roundLedgerTotals (`src/ledger/rounding.ts`)");
  });

  it("an explicit tests lens still controls seed eligibility: the outside src symbol is not a seed", () => {
    const graph = ledgerTestsGraph();
    const pack = build(graph, { goal: SCOPE_GOAL, intent: "general", lens: "tests" });
    expect(pack.lens).toBe("tests");
    expect(pack.queryEntryPoints.queryHint).toContain("--lens tests");
    // Legacy reference (substring scorer).
    expect(contextSeeds(graph, pack, ["fix", "roundledgertotals", "test"]).seeds.map((node) => node.id))
      .toEqual([LEDGER_TEST_SYMBOL, LEDGER_TEST_FILE]);
    // Weighted: only the lens members are candidates (df still counts every file): both 46, rounding.test.ts first by label.
    expect(weightedContextSeeds(graph, pack, ["fix", "roundledgertotals", "test"]).seeds.map((node) => node.id))
      .toEqual([LEDGER_TEST_FILE, LEDGER_TEST_SYMBOL]);
    expect(ids(pack)).toEqual([LEDGER_TEST_FILE, LEDGER_TEST_SYMBOL]);
    expect(paths(pack)).not.toContain("src/ledger/rounding.ts");
  });

  it("a missing goal keeps the recommended orientation lens and its fallback", () => {
    const graph = ledgerTestsGraph();
    const pack = build(graph, { intent: "general" });
    expect(pack.lens).toBe("tests");
    expect(pack.queryEntryPoints.queryHint).toContain("--lens tests");
    expect(ids(pack)).toEqual(orientationIds(graph, "code", contextSeeds(graph, pack).seeds));
  });

  it("function words and their substrings do not manufacture seeds", () => {
    const graph = wordGraph();
    const pack = build(graph, { goal: "Show me the collapse rules to edit", intent: "general" });
    const terms = ["show", "collapse", "rules", "edit"];
    expect(contextSeeds(graph, pack, terms).seeds.map((node) => node.id)).toEqual(["file:collapse"]);
    // Weighted: collapse and rule (folded) occur only in collapseRules; show and edit occur nowhere.
    expect(weightedContextSeeds(graph, pack, terms).seeds.map((node) => node.id)).toEqual(["file:collapse"]);
    expect(ids(pack)).toEqual(["file:collapse"]);
    for (const id of ["file:palette", "file:meter", "file:toggle", "sym:comet", "file:comet", "sym:meteor", "file:meteor"]) {
      expect(ids(pack), id).not.toContain(id);
    }
  });

  it("repeated words do not inflate a seed's rank", () => {
    const graph = graphOf([codeFile("file:sync-queue", "src/core/syncQueue.ts"),
      { id: "sym:ledger-totals", kind: "symbol", label: "ledgerTotals", path: "src/ledger/totals.ts" }, ...starterNodes()]);
    const pack = build(graph, { goal: "sync sync sync sync ledger totals", intent: "general" });
    expect(contextSeeds(graph, pack, ["sync", "ledger", "totals"]).seeds.map((node) => node.id)).toEqual(["sym:ledger-totals", "file:sync-queue"]);
    // Weighted (N = 8 files, each term in one file, weight 13): ledgerTotals 26 + 26, syncQueue 26 (each +20 in code mode).
    expect(weightedContextSeeds(graph, pack, ["sync", "ledger", "totals"]).seeds.map((node) => node.id))
      .toEqual(["sym:ledger-totals", "file:sync-queue"]);
    expect(ids(pack)).toEqual(["sym:ledger-totals", "file:sync-queue"]);
  });

  it("a goal of function words only is not a match: no seeds, orientation fallback", () => {
    const graph = wordGraph();
    const pack = build(graph, { goal: "What is it about?", intent: "general" });
    expect(pack.goal).toBe("What is it about?");
    expect(contextSeeds(graph, pack, []).seeds).toEqual([]);
    expect(weightedContextSeeds(graph, pack, []).seeds).toEqual([]);
    expect(pack.queryIntent?.codeResultCount).toBe(0);
    expect(pack.queryIntent?.topResultKinds).toEqual([]);
    expect(ids(pack)).toEqual(orientationIds(graph, "code", []));
  });

  it("keeps the workspace root out of JSON and Markdown under the all scope and still reaches the named symbol", () => {
    const root = "C:\\Users\\demo\\project";
    const graph = ledgerTestsGraph(root);
    const pack = build(graph, { goal: `Fix roundLedgerTotals in ${root}\\src\\ledger\\rounding.ts`, intent: "general", redactRoot: true });
    expect(pack.lens).toBe("all");
    expect(ids(pack)).toContain(LEDGER_SYMBOL);
    const json = JSON.stringify(pack);
    const markdown = renderGraphAgentContextMarkdown(pack);
    for (const needle of [root, root.replace(/\\/g, "/"), root.replace(/\\/g, "\\\\")]) {
      expect(json, needle).not.toContain(needle);
      expect(markdown, needle).not.toContain(needle);
    }
  });
});

describe("determinism, resolver agreement and immutability", () => {
  const OPTIONS: GraphAgentContextPackOptions = { goal: "Fix rounding of ledger totals", intent: "general", includeVerification: true };
  const TERMS = ["fix", "rounding", "ledger", "totals"];

  it("repeat calls give identical JSON and Markdown, and the frozen input graph is unchanged", () => {
    const graph = ledgerGraph();
    const before = JSON.stringify(graph);
    const first = build(graph, OPTIONS);
    const second = build(graph, OPTIONS);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(renderGraphAgentContextMarkdown(second)).toBe(renderGraphAgentContextMarkdown(first));
    expect(JSON.stringify(graph)).toBe(before);
    expect(Object.isFrozen(graph.nodes[0])).toBe(true);
  });

  it("node-order permutations give the same read-first list, query intent and rendered read-first section", () => {
    const nodes = [...ledgerNodes(), ...starterNodes()];
    const base = build(graphOf(nodes), OPTIONS);
    const permutations = [[...nodes].reverse(), [...nodes.slice(5), ...nodes.slice(0, 5)], [...starterNodes(), ...ledgerNodes()]];
    for (const [index, permuted] of permutations.entries()) {
      const pack = build(graphOf(permuted), OPTIONS);
      expect(ids(pack), `permutation ${index}`).toEqual(ids(base));
      expect(pack.queryIntent, `permutation ${index}`).toEqual(base.queryIntent);
      expect(markdownReadFirstLines(pack), `permutation ${index}`).toEqual(markdownReadFirstLines(base));
    }
  });

  it("read-first equals the context seeds in memory, JSON and Markdown; query intent and lens are emitted consistently", () => {
    const graph = ledgerGraph();
    const pack = build(graph, OPTIONS);
    const result = weightedContextSeeds(graph, pack, TERMS);
    expect(pack.queryIntent).toEqual(result.intent);
    expect(ids(pack)).toEqual(orderForMode("code", result.seeds));
    // N = 7, rounding, ledger and totals each in one file (weight 12): symbol 24 x 3 + 20 = 92, file 24 + 12 + 20 = 56.
    expect(ids(pack)).toEqual([LEDGER_SYMBOL, LEDGER_FILE]);
    expect(contextSeeds(graph, pack, TERMS).seeds.map((node) => node.id)).toEqual([LEDGER_SYMBOL, LEDGER_FILE]);
    const parsed = JSON.parse(JSON.stringify(pack)) as GraphAgentContextPack;
    expect(parsed.readFirstNodes.map((node) => node.id)).toEqual(ids(pack));
    expect(parsed.lens).toBe("all");
    const lines = markdownReadFirstLines(pack);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^- \[symbol\] roundLedgerTotals \(`src\/ledger\/rounding\.ts`\) — `[^`]+`$/);
    expect(lines[1]).toMatch(/^- \[code_file\] rounding\.ts \(`src\/ledger\/rounding\.ts`\) — `[^`]+`$/);
    for (const [, label] of STARTERS) expect(lines.join("\n"), label).not.toContain(label);
  });
});
