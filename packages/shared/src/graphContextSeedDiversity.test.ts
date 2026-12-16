/**
 * File-diverse query seeds for goal context packs. Before the seed cap, a goal pack admits the best-ranked node of each
 * distinct source file (a pathless node by its ID), then fills spare slots with the next-ranked nodes; the chosen seeds keep
 * their rank order. Other callers keep the rank-order cap. Expected IDs are written out independently from the ranking
 * rules (term lengths, surface bonuses, label tie-breaks); the public ranker is used only to show which candidates are
 * eligible and in what order. Fixtures are neutral synthetic graphs.
 *
 * The resolver and query expectations (RANK_ORDER, RANK_CAPPED, FILE_DIVERSE, MODE_EXPECTED) use the default substring
 * scorer. A goal pack also opts into context-weighted matching, so pack expectations are the separately named *_CONTEXT
 * values, derived by hand from graphContextTermMatch.ts (weight = round(5 * (1 + ln((N + 1) / (df + 1)))) over N distinct
 * files; name x2, directory x1; then the unchanged mode adjustments; ties by label, then path and ID) and checked against the
 * query with the same CONTEXT options.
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
import { findGraphSeedNodes, queryUnifiedCodeGraph, resolveGraphSeedNodes, type GraphQueryEngineOptions } from "./graphQueryEngine.js";
import { isGraphCodeSurfaceKind, isGraphDocSurfaceKind, rankGraphNodesForQueryIntent, type GraphQueryIntentMode } from "./graphQueryIntent.js";
import { getStartGuidanceReadFirstNodes, rankStartGuidanceNodes } from "./graphStartGuidance.js";

/** Term lengths: ledger 6, rounding 8, audit 5, cash 4, tax 3. The goal's context seed terms are exactly these five. */
const GOAL = "ledger rounding audit cash tax";
const TERMS = ["ledger", "rounding", "audit", "cash", "tax"];
const DEFAULT_FOCUS_QUERY = "entrypoint main service controller";
const DIVERSE = { seedSelection: "file-diverse" } as const;
/** What a goal pack passes to the query: file-diverse selection with context-weighted matching. */
const CONTEXT = { seedSelection: "file-diverse", seedScoring: "context-weighted" } as const;
const MARKDOWN_OPTIONS = { renderForBudget: renderGraphAgentContextMarkdown, budgetRepresentation: "Markdown" };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function graphOf(nodes: UnifiedCodeGraphNode[], workspaceRoot = "/workspace"): UnifiedCodeGraph {
  return deepFreeze({
    schemaVersion: "1", workspaceRoot, generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], nodes, edges: [], diagnostics: [],
  });
}

function symbol(id: string, label: string, path?: string): UnifiedCodeGraphNode {
  return { id, kind: "symbol", label, ...(path === undefined ? {} : { path }) };
}

function codeFile(id: string, path: string): UnifiedCodeGraphNode {
  return { id, kind: "code_file", label: path.split("/").pop()!, path };
}

const A_PATH = "src/ledger/rounding.ts";

/**
 * Five symbols of one file, ranked first in code mode: the path gives every one ledger+rounding (14); the labels add
 * audit+cash (23), audit (19), cash (18), tax (17) or nothing (14); code mode adds 20 (43, 39, 38, 37, 34).
 */
function fileA(path = A_PATH): UnifiedCodeGraphNode[] {
  return [
    symbol("n:a1", "auditCashRounding", path), symbol("n:a2", "auditRounding", path), symbol("n:a3", "cashRounding", path),
    symbol("n:a4", "taxRounding", path), symbol("n:a5", "roundingMode", path),
  ];
}

/** Four further eligible files, one node each: rounding 8 (28), ledger 6 (26), audit 5 (25), cash 4 (24) in code mode. */
function filesBToE(): UnifiedCodeGraphNode[] {
  return [
    symbol("n:b", "applyPolicy", "src/rounding/policy.ts"), symbol("n:c", "postJournal", "src/ledger/journal.ts"),
    symbol("n:d", "recordTrail", "src/audit/trail.ts"), symbol("n:e", "openDrawer", "src/cash/drawer.ts"),
  ];
}

/** Matches no goal term: never eligible. */
const UNRELATED = symbol("n:f", "renderButton", "src/ui/button.ts");
const crowdedNodes = () => [...fileA(), ...filesBToE(), UNRELATED];
const crowded = () => graphOf(crowdedNodes());

const RANK_ORDER = ["n:a1", "n:a2", "n:a3", "n:a4", "n:a5", "n:b", "n:c", "n:d", "n:e"];
const RANK_CAPPED = ["n:a1", "n:a2", "n:a3", "n:a4", "n:a5"];
const FILE_DIVERSE = ["n:a1", "n:b", "n:c", "n:d", "n:e"];
/**
 * Context-weighted file-diverse seeds for the crowded fixture (with or without the six starter files). Every goal term
 * except tax occurs in two files (A and one of B-E), tax only in A. A1 leads (audit, cash and rounding names plus the
 * ledger directory); B-E each match one directory term of equal weight (12 with the starters, N = 12; 9 without, N = 6),
 * so they tie and order by label: applyPolicy < openDrawer < postJournal < recordTrail.
 */
const FILE_DIVERSE_CONTEXT = ["n:a1", "n:b", "n:e", "n:c", "n:d"];

/** Unrelated class-like hubs that lead start guidance and share no term with GOAL. */
const STARTERS = [["orbit", "OrbitController"], ["nebula", "NebulaService"], ["quasar", "QuasarAdapter"],
  ["pulsar", "PulsarManager"], ["comet", "CometProvider"], ["meteor", "MeteorRepository"]] as const;
const STARTER_IDS = STARTERS.flatMap(([name]) => [`sym:${name}`, `file:${name}`]);

function starterNodes(): UnifiedCodeGraphNode[] {
  return STARTERS.flatMap(([name, label]): UnifiedCodeGraphNode[] => [
    { id: `sym:${name}`, kind: "symbol", label, path: `src/${name}/${label}.ts`, metadata: { scannerSymbolKind: "class" } },
    codeFile(`file:${name}`, `src/${name}/${label}.ts`),
  ]);
}

function build(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions) {
  return buildGraphAgentContextPack(graph, { budget: 1_000_000, ...options });
}

function query(graph: UnifiedCodeGraph, options: GraphQueryEngineOptions = {}, mode: GraphQueryIntentMode = "code") {
  return queryUnifiedCodeGraph(graph, GOAL, { budget: 16, intentMode: mode, lens: "all", seedTerms: TERMS, ...options });
}

const seedIds = (nodes: UnifiedCodeGraphNode[]) => nodes.map((node) => node.id);
const ids = (pack: GraphAgentContextPack) => pack.readFirstNodes.map((node) => node.id);

function markdownReadFirstLines(pack: GraphAgentContextPack) {
  return renderGraphAgentContextMarkdown(pack).split("\n## Read first\n")[1]!.split("\n\n")[0]!.split("\n");
}

describe("goal seeds: one first-pass slot per source file before the cap", () => {
  it("setup: five same-file nodes rank above four other eligible files, so the rank-order cap takes only the first file", () => {
    const graph = crowded();
    const { ranked } = rankGraphNodesForQueryIntent(graph.nodes, GOAL, "code", TERMS);
    expect(ranked.map((entry) => entry.node.id)).toEqual(RANK_ORDER);
    expect(ranked.map((entry) => entry.score)).toEqual([43, 39, 38, 37, 34, 28, 26, 25, 24]);
    expect(ranked.every((entry) => entry.queryRelevant && entry.score > 0)).toBe(true);
    const capped = query(graph).seeds;
    expect(seedIds(capped)).toEqual(RANK_CAPPED);
    expect(new Set(capped.map((node) => node.path))).toEqual(new Set([A_PATH]));
  });

  it("file-diverse selection admits file A's best node and the next four eligible files (resolver and query)", () => {
    const graph = crowded();
    const resolved = resolveGraphSeedNodes(graph, GOAL, 5, "code", TERMS, "file-diverse");
    expect(seedIds(resolved.seeds)).toEqual(FILE_DIVERSE);
    expect(resolved.rankedSeeds.map((entry) => entry.score)).toEqual([43, 28, 26, 25, 24]);
    const result = query(graph, DIVERSE);
    expect(seedIds(result.seeds)).toEqual(FILE_DIVERSE);
    expect(result.seeds.map((node) => node.path))
      .toEqual([A_PATH, "src/rounding/policy.ts", "src/ledger/journal.ts", "src/audit/trail.ts", "src/cash/drawer.ts"]);
    // The representative is the original graph node (ID, kind, label and path), not a synthesized file entry.
    expect(result.seeds[0]).toBe(graph.nodes[0]);
    expect(result.seeds[1]).toBe(graph.nodes[5]);
    // B-E are real evidence: each is a ranked, positive-score candidate below all five file-A nodes.
    const { ranked } = rankGraphNodesForQueryIntent(graph.nodes, GOAL, "code", TERMS);
    for (const id of ["n:b", "n:c", "n:d", "n:e"]) {
      const position = ranked.findIndex((entry) => entry.node.id === id);
      expect(position, id).toBeGreaterThanOrEqual(5);
      expect(ranked[position]!.score, id).toBeGreaterThan(0);
    }
    expect(seedIds(result.seeds)).not.toContain("n:f");
  });

  it("a goal pack's read-first holds five distinct files in JSON and Markdown, with no global guidance", () => {
    const graph = graphOf([...crowdedNodes(), ...starterNodes()]);
    const pack = build(graph, { goal: GOAL, intent: "general" });
    expect(pack.lens).toBe("all");
    // The substring query's file-diverse selection has the same five files in its own order.
    expect(seedIds(query(graph, DIVERSE).seeds)).toEqual(FILE_DIVERSE);
    expect(seedIds(query(graph, CONTEXT).seeds)).toEqual(FILE_DIVERSE_CONTEXT);
    expect(ids(pack)).toEqual(FILE_DIVERSE_CONTEXT);
    expect(new Set(pack.readFirstNodes.map((node) => node.path)).size).toBe(5);
    for (const id of STARTER_IDS) expect(ids(pack), id).not.toContain(id);
    // Query intent is summarized from the selected seeds: the same resolver call with the pack's options agrees exactly.
    expect(pack.queryIntent).toEqual(query(graph, CONTEXT).intent);
    const parsed = JSON.parse(JSON.stringify(pack)) as GraphAgentContextPack;
    expect(parsed.readFirstNodes.map((node) => node.id)).toEqual(FILE_DIVERSE_CONTEXT);
    const lines = markdownReadFirstLines(pack);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^- \[symbol\] auditCashRounding \(`src\/ledger\/rounding\.ts`\) — `[^`]+`$/);
    expect(lines.slice(1).map((line) => /\(`([^`]+)`\)/.exec(line)![1]))
      .toEqual(["src/rounding/policy.ts", "src/cash/drawer.ts", "src/ledger/journal.ts", "src/audit/trail.ts"]);
  });

  it("same-file multiplication neither raises the file's representative score nor takes more first-pass slots", () => {
    const extra = Array.from({ length: 20 }, (_, index) => symbol(`n:a-step-${index + 1}`, `roundingStep${String(index + 1).padStart(2, "0")}`, A_PATH));
    const single = graphOf([fileA()[0]!, ...filesBToE()]);
    const multiplied = graphOf([...crowdedNodes(), ...extra]);
    for (const graph of [single, crowded(), multiplied]) {
      const resolved = resolveGraphSeedNodes(graph, GOAL, 5, "code", TERMS, "file-diverse");
      expect(seedIds(resolved.seeds)).toEqual(FILE_DIVERSE);
      expect(resolved.rankedSeeds[0]!.score).toBe(43);
      expect(resolved.seeds.filter((node) => node.path === A_PATH)).toHaveLength(1);
    }
    // Without the opt-in the multiplied file still fills the cap with its own five best nodes.
    expect(seedIds(query(multiplied).seeds)).toEqual(RANK_CAPPED);
  });

  it("selection is deterministic across node-order permutations and leaves the frozen input unchanged", () => {
    const nodes = crowdedNodes();
    const permutations = [nodes, [...nodes].reverse(), [...nodes.slice(4), ...nodes.slice(0, 4)], [...filesBToE(), UNRELATED, ...fileA()]];
    for (const [index, permuted] of permutations.entries()) {
      const graph = graphOf(permuted);
      const before = JSON.stringify(graph);
      expect(seedIds(query(graph, DIVERSE).seeds), `permutation ${index}`).toEqual(FILE_DIVERSE);
      expect(seedIds(query(graph, CONTEXT).seeds), `permutation ${index}`).toEqual(FILE_DIVERSE_CONTEXT);
      expect(ids(build(graph, { goal: GOAL, intent: "general" })), `permutation ${index}`).toEqual(FILE_DIVERSE_CONTEXT);
      expect(JSON.stringify(graph), `permutation ${index}`).toBe(before);
      expect(Object.isFrozen(graph.nodes[0])).toBe(true);
    }
  });
});

describe("spare slots and unchanged selections", () => {
  it("two files with many matching nodes: file B's best node is admitted and spare slots keep A's next nodes in rank order", () => {
    // B: rounding 8 plus audit (13) or cash (12) or nothing (8); code mode 33, 32, 28.
    const graph = graphOf([...fileA(), symbol("n:b1", "applyPolicy", "src/rounding/policy.ts"),
      symbol("n:b2", "auditPolicy", "src/rounding/policy.ts"), symbol("n:b3", "cashPolicy", "src/rounding/policy.ts")]);
    expect(rankGraphNodesForQueryIntent(graph.nodes, GOAL, "code", TERMS).ranked.map((entry) => entry.node.id))
      .toEqual(["n:a1", "n:a2", "n:a3", "n:a4", "n:a5", "n:b2", "n:b3", "n:b1"]);
    expect(seedIds(query(graph).seeds)).toEqual(RANK_CAPPED);
    expect(seedIds(query(graph, DIVERSE).seeds)).toEqual(["n:a1", "n:a2", "n:a3", "n:a4", "n:b2"]);
  });

  it("a single matching file keeps its five best symbols in rank order (no competing file to admit)", () => {
    const graph = graphOf([...fileA(), symbol("n:a6", "roundingZone", A_PATH), UNRELATED]);
    expect(seedIds(query(graph).seeds)).toEqual(RANK_CAPPED);
    expect(seedIds(query(graph, DIVERSE).seeds)).toEqual(RANK_CAPPED);
    // Weighted (N = 2, each term in A only, weight 7): A1 69, then A2-A4 55 (label order), then A5 and A6 41
    // (roundingMode < roundingZone), so the five best are again A1-A5.
    expect(seedIds(query(graph, CONTEXT).seeds)).toEqual(RANK_CAPPED);
    expect(ids(build(graph, { goal: GOAL, intent: "general" }))).toEqual(RANK_CAPPED);
  });

  it("when every eligible candidate fits, or the capped list is already file-diverse, selection and order are unchanged", () => {
    const fits = graphOf([fileA()[0]!, fileA()[1]!, ...filesBToE().slice(0, 2), UNRELATED]);
    expect(seedIds(query(fits).seeds)).toEqual(["n:a1", "n:a2", "n:b", "n:c"]);
    expect(seedIds(query(fits, DIVERSE).seeds)).toEqual(["n:a1", "n:a2", "n:b", "n:c"]);
    // Already diverse: A1, B-E and a lower sixth file G (tax 3, code mode 23).
    const diverse = graphOf([fileA()[0]!, ...filesBToE(), symbol("n:g", "lookupRate", "src/tax/rate.ts")]);
    expect(seedIds(query(diverse).seeds)).toEqual(FILE_DIVERSE);
    expect(seedIds(query(diverse, DIVERSE).seeds)).toEqual(FILE_DIVERSE);
  });
});

describe("source identity", () => {
  it("different directories with the same basename are different files", () => {
    // A at src/ledger/index.ts: ledger from the path, rounding and the rest from the labels (the same 43..34 scores).
    const graph = graphOf([...fileA("src/ledger/index.ts"), symbol("n:b", "applyPolicy", "src/rounding/index.ts"),
      symbol("n:c", "recordTrail", "src/audit/index.ts")]);
    expect(seedIds(query(graph).seeds)).toEqual(RANK_CAPPED);
    const seeds = query(graph, DIVERSE).seeds;
    expect(seedIds(seeds)).toEqual(["n:a1", "n:a2", "n:a3", "n:b", "n:c"]);
    expect(seeds.map((node) => node.path)).toEqual(["src/ledger/index.ts", "src/ledger/index.ts", "src/ledger/index.ts",
      "src/rounding/index.ts", "src/audit/index.ts"]);
  });

  it("pathless nodes are distinct by ID and never collide with a path of the same text", () => {
    // Pathless routes (audit 5: 25) and a command whose ID is the text of E's path (cash 4: 24, label tie-break first).
    const graph = graphOf([...fileA(),
      { id: "n:p1", kind: "route", label: "auditRoute" }, { id: "n:p2", kind: "route", label: "auditGate" },
      { id: "src/cash/drawer.ts", kind: "command", label: "drawerCommand" }, symbol("n:e", "openDrawer", "src/cash/drawer.ts")]);
    expect(rankGraphNodesForQueryIntent(graph.nodes, GOAL, "code", TERMS).ranked.map((entry) => entry.node.id))
      .toEqual([...RANK_CAPPED, "n:p2", "n:p1", "src/cash/drawer.ts", "n:e"]);
    expect(seedIds(query(graph).seeds)).toEqual(RANK_CAPPED);
    expect(seedIds(query(graph, DIVERSE).seeds)).toEqual(["n:a1", "n:p2", "n:p1", "src/cash/drawer.ts", "n:e"]);
  });

  it("separator and leading ./ variants of one path are one file; case-distinct paths are different files", () => {
    const graph = graphOf([
      symbol("n:v1", "auditCashRounding", "src/ledger/rounding.ts"), symbol("n:v2", "auditRounding", "src\\ledger\\rounding.ts"),
      symbol("n:v3", "cashRounding", "./src/ledger/rounding.ts"), symbol("n:v4", "taxRounding", "src/Ledger/Rounding.ts"),
      symbol("n:v5", "roundingMode", "src/ledger/rounding.ts"), ...filesBToE(),
    ]);
    expect(seedIds(query(graph).seeds)).toEqual(["n:v1", "n:v2", "n:v3", "n:v4", "n:v5"]);
    expect(seedIds(query(graph, DIVERSE).seeds)).toEqual(["n:v1", "n:v4", "n:b", "n:c", "n:d"]);
  });

  it("original paths that redact to the same visible text stay distinct, and the rendered read-first shows only the safe text", () => {
    const root = "C:\\work\\repo";
    // Two outside-workspace files that both render as <path>/util.ts (ledger 6: 26; label tie-break formatAmount first).
    const graph = graphOf([...fileA(), symbol("n:v1", "formatAmount", "D:\\vendorA\\ledger\\util.ts"),
      symbol("n:v2", "parseAmount", "D:\\vendorB\\ledger\\util.ts"), ...starterNodes()], root);
    const expected = ["n:a1", "n:a2", "n:a3", "n:v1", "n:v2"];
    expect(seedIds(query(graph, DIVERSE).seeds)).toEqual(expected);
    // Weighted (N = 9; ledger in three files, weight 10; the other terms only in A, weight 13): A1 108, A2-A4 82, A5 56, and
    // the two util.ts files 30 each (ledger directory; formatAmount first). First pass A1, V1, V2; spare slots A2, A3.
    expect(seedIds(query(graph, CONTEXT).seeds)).toEqual(expected);
    const pack = build(graph, { goal: GOAL, intent: "general", redactRoot: true });
    expect(ids(pack)).toEqual(expected);
    expect(pack.readFirstNodes.map((node) => node.path))
      .toEqual([A_PATH, A_PATH, A_PATH, "<path>/util.ts", "<path>/util.ts"]);
    const lines = markdownReadFirstLines(pack);
    expect(lines.filter((line) => line.includes("(`<path>/util.ts`)"))).toHaveLength(2);
    const readFirstJson = JSON.stringify(pack.readFirstNodes);
    for (const needle of ["vendorA", "vendorB", "D:\\", "D:/"]) {
      expect(readFirstJson, needle).not.toContain(needle);
      expect(lines.join("\n"), needle).not.toContain(needle);
    }
  });
});

describe("scope, modes, opt-in and fallbacks", () => {
  it("an explicit lens still controls eligibility: a stronger file outside the lens never takes a slot", () => {
    const tests = "tests/ledger/rounding.test.ts";
    const graph = graphOf([
      symbol("n:x", "auditCashTaxRounding", A_PATH), ...fileA(tests).map((node) => ({ ...node, id: node.id.replace("n:a", "n:t") })),
      symbol("n:tb", "applyPolicy", "tests/rounding/policy.test.ts"), symbol("n:tc", "postJournal", "tests/ledger/journal.test.ts"),
      symbol("n:td", "recordTrail", "tests/audit/trail.test.ts"), symbol("n:te", "openDrawer", "tests/cash/drawer.test.ts"),
    ]);
    expect(seedIds(query(graph, { ...DIVERSE, lens: "tests" }).seeds)).toEqual(["n:t1", "n:tb", "n:tc", "n:td", "n:te"]);
    expect(seedIds(query(graph, { lens: "tests" }).seeds)).toEqual(["n:t1", "n:t2", "n:t3", "n:t4", "n:t5"]);
    // Without a lens the outside file is eligible and leads (46).
    expect(seedIds(query(graph, DIVERSE).seeds)).toEqual(["n:x", "n:t1", "n:tb", "n:tc", "n:td"]);
    // Weighted (N = 6 files over the whole graph; ledger, rounding, audit and cash in three files, weight 8; tax in two,
    // weight 9): X 94 and T1 76 lead; TB-TE match one directory term each (28) and order by label: applyPolicy < openDrawer <
    // postJournal < recordTrail. The tests lens removes X; without it X still leads.
    const lensContext = ["n:t1", "n:tb", "n:te", "n:tc", "n:td"];
    expect(seedIds(query(graph, { ...CONTEXT, lens: "tests" }).seeds)).toEqual(lensContext);
    expect(seedIds(query(graph, CONTEXT).seeds)).toEqual(["n:x", "n:t1", "n:tb", "n:te", "n:tc"]);
    const pack = build(graph, { goal: GOAL, intent: "general", lens: "tests" });
    expect(pack.lens).toBe("tests");
    expect(ids(pack)).toEqual(lensContext);
    expect(pack.readFirstNodes.map((node) => node.path)).not.toContain(A_PATH);
  });

  /**
   * One code symbol (A1) and documentation: five sections of docs/ledger-rounding.md (substring section scores 3 x term
   * lengths: 69, 57, 54, 51, 42) and three single-term doc files. Each mode keeps its own surface ordering and doc handling.
   */
  function docsGraph() {
    const doc = "docs/ledger-rounding.md";
    const section = (id: string, label: string): UnifiedCodeGraphNode => ({ id, kind: "doc_section", label, path: doc });
    const docFile = (id: string, path: string): UnifiedCodeGraphNode => ({ id, kind: "doc_file", label: path.split("/").pop()!, path });
    return graphOf([fileA()[0]!, section("n:s1", "Audit and cash rounding"), section("n:s2", "Audit rounding"),
      section("n:s3", "Cash rounding"), section("n:s4", "Tax rounding"), section("n:s5", "Rounding modes"),
      docFile("n:at", "docs/audit-trail.md"), docFile("n:cd", "docs/cash-drawer.md"), docFile("n:tr", "docs/tax-rates.md")]);
  }
  const MODE_EXPECTED: Record<GraphQueryIntentMode, { rank: string[]; diverse: string[] }> = {
    code: { rank: ["n:a1", "n:s1", "n:s2", "n:s3", "n:s4"], diverse: ["n:a1", "n:s1", "n:at", "n:cd", "n:tr"] },
    docs: { rank: ["n:s1", "n:s2", "n:s3", "n:s4", "n:s5"], diverse: ["n:s1", "n:at", "n:cd", "n:tr", "n:a1"] },
    balanced: { rank: ["n:s1", "n:s2", "n:s3", "n:s4", "n:s5"], diverse: ["n:s1", "n:a1", "n:at", "n:cd", "n:tr"] },
  };

  /**
   * Context-weighted pack seeds. N = 5 files (A, the ledger-rounding doc and the three doc files); ledger, rounding and tax
   * occur in two files (weight 8), audit and cash in three (weight 7). Base scores: A1 52, S1 60, S4 48, S2 and S3 46, S5 32,
   * tax-rates 16, audit-trail and cash-drawer 14. Code: A1 72; docs -30 (floor 1) -> S1 30, S4 18, S2 16, S3 16, S5 2, files
   * 1. Docs: docs +40 +25 -> S1 125, S4 113, S2 111, S3 111, S5 97, tax-rates 81, audit-trail 79, cash-drawer 79; A1 57.
   * Balanced (ambiguous shape, no keyword-only penalty): A1 64, S1 60, S4 48, S2 46, S3 46, S5 32, 16, 14, 14. Each mode's
   * file-diverse first pass takes one section and the three doc files; the doc-seed merge adds nothing new.
   */
  const MODE_CONTEXT_DIVERSE: Record<GraphQueryIntentMode, string[]> = {
    code: ["n:a1", "n:s1", "n:at", "n:cd", "n:tr"],
    docs: ["n:s1", "n:tr", "n:at", "n:cd", "n:a1"],
    balanced: ["n:a1", "n:s1", "n:tr", "n:at", "n:cd"],
  };

  for (const mode of ["code", "docs", "balanced"] as const) {
    it(`${mode} mode keeps its ordering rule and doc handling, choosing each file's best node`, () => {
      const graph = docsGraph();
      expect(seedIds(query(graph, {}, mode).seeds)).toEqual(MODE_EXPECTED[mode].rank);
      expect(seedIds(query(graph, DIVERSE, mode).seeds)).toEqual(MODE_EXPECTED[mode].diverse);
      expect(seedIds(query(graph, CONTEXT, mode).seeds)).toEqual(MODE_CONTEXT_DIVERSE[mode]);
      const pack = build(graph, { goal: GOAL, queryMode: mode });
      expect(pack.queryIntent?.requestedMode).toBe(mode);
      expect(pack.queryIntent).toEqual(query(graph, CONTEXT, mode).intent);
      expect(ids(pack)).toEqual(MODE_CONTEXT_DIVERSE[mode]);
      const first = pack.readFirstNodes[0]!.kind as UnifiedCodeGraphNode["kind"];
      if (mode === "code") expect(isGraphCodeSurfaceKind(first)).toBe(true);
      if (mode === "docs") expect(isGraphDocSurfaceKind(first)).toBe(true);
    });
  }

  it("the opt-in is explicit: omitted, undefined and rank options give the unchanged rank-order cap", () => {
    const graph = crowded();
    const omitted = queryUnifiedCodeGraph(graph, GOAL, { budget: 16, intentMode: "code", lens: "all", seedTerms: TERMS });
    for (const options of [{ seedSelection: undefined }, { seedSelection: "rank" }] as GraphQueryEngineOptions[]) {
      expect(query(graph, options)).toEqual(omitted);
    }
    expect(seedIds(omitted.seeds)).toEqual(RANK_CAPPED);
    expect(resolveGraphSeedNodes(graph, GOAL, 5, "code", TERMS)).toEqual(resolveGraphSeedNodes(graph, GOAL, 5, "code", TERMS, "rank"));
    // Callers without context seed terms (graph:query style) and the public helper keep the default tokenizer and cap.
    expect(seedIds(queryUnifiedCodeGraph(graph, GOAL, { intentMode: "code" }).seeds)).toEqual(RANK_CAPPED);
    expect(seedIds(findGraphSeedNodes(graph, GOAL, 5, "code"))).toEqual(RANK_CAPPED);
  });

  it("empty and unmatched inputs give no seeds under either selection, and the pack keeps its orientation fallback", () => {
    expect(query(graphOf([]), DIVERSE).seeds).toEqual([]);
    const graph = graphOf([...crowdedNodes(), ...starterNodes()]);
    for (const options of [{}, DIVERSE]) {
      expect(queryUnifiedCodeGraph(graph, "zeppelin quorum", { intentMode: "code", lens: "all", seedTerms: ["zeppelin", "quorum"], ...options }).seeds)
        .toEqual([]);
    }
    const pack = build(graph, { goal: "zeppelin quorum", intent: "general" });
    expect(pack.queryIntent?.codeResultCount).toBe(0);
    const fallback = rankStartGuidanceNodes(graph.nodes, { queryMode: "code" }).slice(0, 6).map((node) => node.id);
    expect(ids(pack).slice(0, 6)).toEqual(fallback);
    expect(ids(pack).some((id) => STARTER_IDS.includes(id))).toBe(true);
  });

  it("a missing goal keeps the rank-order cap and the orientation composition", () => {
    // Default focus terms: entrypoint 10, main 4 (from the path), service 7, controller 10; code mode adds 20.
    const main = "src/app/main.ts";
    const graph = graphOf([symbol("n:m1", "entrypointServiceController", main), symbol("n:m2", "serviceController", main),
      symbol("n:m3", "mainController", main), symbol("n:m4", "mainService", main), symbol("n:m5", "mainServiceLoop", main),
      symbol("n:r", "routeTable", "src/api/main/routes.ts")]);
    const pack = build(graph, { intent: "general" });
    expect(pack.goal).toBeUndefined();
    const rankSeeds = queryUnifiedCodeGraph(graph, DEFAULT_FOCUS_QUERY, { budget: 16, intentMode: "code", lens: pack.lens }).seeds;
    expect(seedIds(rankSeeds)).toEqual(["n:m1", "n:m2", "n:m3", "n:m4", "n:m5"]);
    expect(ids(pack).slice(0, 5)).toEqual(["n:m1", "n:m2", "n:m3", "n:m4", "n:m5"]);
    const guidance = getStartGuidanceReadFirstNodes(graph, 12, { queryMode: "code" }).map((node) => node.id);
    expect(ids(pack)).toEqual([...new Set([...seedIds(rankSeeds), ...guidance])].slice(0, 12));
  });
});

const SHELL = { preload: "src/shell/preload.ts", bridge: "src/shell/ipc-bridge.ts", test: "tests/shell/preload.security.test.ts" };
const SHELL_CRITICAL = [SHELL.bridge, SHELL.preload, SHELL.test].sort();
const BOOST_GOAL = "Tighten preload bridge checks";

/**
 * The shell files plus five preload symbols that outrank them (tighten 7, preload 7 from the path, bridge 6, checks 6:
 * 46, 40, 39, 33, 33 in code mode; the test and preload files 27, the bridge file 26) and unrelated starters.
 */
function shellGraph(): UnifiedCodeGraph {
  return graphOf([
    codeFile("file:shell-preload", SHELL.preload), codeFile("file:shell-ipc-bridge", SHELL.bridge),
    codeFile("file:shell-preload-test", SHELL.test),
    symbol("n:p1", "tightenBridgeChecks", SHELL.preload), symbol("n:p2", "bridgeChecks", SHELL.preload),
    symbol("n:p3", "tightenChecks", SHELL.preload), symbol("n:p4", "preloadBridge", SHELL.preload),
    symbol("n:p5", "preloadChecks", SHELL.preload), ...starterNodes(),
  ]);
}

function attempt(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions) {
  try {
    return { pack: buildGraphAgentContextPack(graph, options) } as const;
  } catch (error) {
    return { error: error as GraphContextBudgetError } as const;
  }
}

function actionable(pack: GraphAgentContextPack) {
  return new Set([...pack.readFirstNodes.map((node) => node.path ?? ""), ...(pack.taskVerification?.likelyFiles ?? []),
    ...(pack.taskVerification?.likelyTests ?? [])].filter(Boolean));
}

describe("intent boosts, critical paths and budgets with file-diverse seeds", () => {
  it("security boosts still prepend the critical files; the preload file takes one first-pass seed slot", () => {
    const graph = shellGraph();
    const seeds = queryUnifiedCodeGraph(graph, BOOST_GOAL, {
      budget: 16, intentMode: "code", lens: "all", seedTerms: ["tighten", "preload", "bridge", "checks"], ...DIVERSE,
    }).seeds;
    expect(seedIds(seeds)).toEqual(["n:p1", "n:p3", "n:p2", "file:shell-preload-test", "file:shell-ipc-bridge"]);
    const pack = build(graph, { goal: BOOST_GOAL, intent: "security", includeVerification: true });
    expect([...ids(pack).slice(0, 3)].sort()).toEqual(["file:shell-ipc-bridge", "file:shell-preload", "file:shell-preload-test"]);
    expect(ids(pack).slice(3)).toEqual(["n:p1", "n:p3", "n:p2"]);
    expect([...(pack.reservedCriticalPaths ?? [])].sort()).toEqual(SHELL_CRITICAL);
  });

  for (const markdown of [false, true]) {
    const format = markdown ? "Markdown" : "compact JSON";
    it(`a constrained budget is honoured with critical paths actionable; an insufficient one fails with its own budget (${format})`, () => {
      const graph = shellGraph();
      const options: GraphAgentContextPackOptions = {
        goal: BOOST_GOAL, intent: "security", includeVerification: true, ...(markdown ? MARKDOWN_OPTIONS : {}),
      };
      const render = (pack: GraphAgentContextPack) => (markdown ? renderGraphAgentContextMarkdown(pack) : JSON.stringify(pack));
      const untrimmed = build(graph, options);
      const full = render(untrimmed).length;
      const insufficient = attempt(graph, { ...options, budget: 100 });
      expect("error" in insufficient).toBe(true);
      const error = (insufficient as { error: GraphContextBudgetError }).error;
      expect(error).toBeInstanceOf(GraphContextBudgetError);
      expect(error.requestedBudget).toBe(100);
      expect(error.measuredSize).toBeGreaterThan(100);
      const constrained = error.measuredSize + Math.floor((full - error.measuredSize) / 2);
      expect(constrained, "the constrained budget is below the untrimmed size").toBeLessThan(full);
      const fits = attempt(graph, { ...options, budget: constrained });
      expect("pack" in fits, `budget ${constrained} (untrimmed ${full}, trimmed ${error.measuredSize})`).toBe(true);
      const pack = (fits as { pack: GraphAgentContextPack }).pack;
      const rendered = render(pack);
      console.info(`[seed-diversity budget ${format}] untrimmed=${full} trimmed@100=${error.measuredSize} budget=${constrained} rendered=${rendered.length}`);
      expect(rendered.length).toBeLessThanOrEqual(constrained);
      if (!markdown) expect(pack.estimatedSize).toBe(rendered.length);
      expect([...(pack.reservedCriticalPaths ?? [])].sort()).toEqual(SHELL_CRITICAL);
      for (const path of SHELL_CRITICAL) expect(actionable(pack).has(path), `${path} actionable in ${format}`).toBe(true);
      expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).not.toContain("critical_path_truncated");
    });
  }
});
