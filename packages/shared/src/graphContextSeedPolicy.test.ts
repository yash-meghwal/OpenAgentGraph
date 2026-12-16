/**
 * Context seed terms and the opt-in query seam. extractContextSeedTerms is a lexical policy for graph:context goals only;
 * graph:query/graph:path and the public query helpers keep the default tokenizer whenever no term override is passed.
 * Fixtures are neutral synthetic graphs; expected terms and IDs are written out by hand.
 */
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphNode } from "./codeGraph.js";
import { extractContextSeedTerms } from "./graphContextSeedPolicy.js";
import { findGraphSeedNodes, queryUnifiedCodeGraph, rankGraphNodeCandidates, resolveGraphSeedNodes } from "./graphQueryEngine.js";
import { rankGraphNodesForQueryIntent, scoreGraphNodeForQueryIntent } from "./graphQueryIntent.js";
import { tokenizeGraphPathSeedQuery } from "./graphPathSeedResolution.js";

function codeFile(id: string, path: string): UnifiedCodeGraphNode {
  return { id, kind: "code_file", label: path.split("/").pop()!, path };
}

function graphOf(nodes: UnifiedCodeGraphNode[]): UnifiedCodeGraph {
  return { schemaVersion: "1", workspaceRoot: "/workspace", generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], nodes, edges: [], diagnostics: [] };
}

/** Names containing function-word substrings: "the"/"me" (paletteTheme), "me" (meterGauge), "to"/"it" (toggleSwitch). */
function wordGraph() {
  return graphOf([
    codeFile("file:collapse", "src/layout/collapseRules.ts"), codeFile("file:palette", "src/style/paletteTheme.ts"),
    codeFile("file:meter", "src/core/meterGauge.ts"), codeFile("file:toggle", "src/core/toggleSwitch.ts"),
  ]);
}

/** Short identifiers and filenames: an `id` field, a provider whose name contains "id", io.ts beside version.ts, where.ts. */
function shortGraph() {
  return graphOf([
    { id: "sym:record-id", kind: "symbol", label: "id", path: "src/model/record.ts", metadata: { scannerSymbolKind: "field" } },
    codeFile("file:provider", "src/core/provider.ts"), codeFile("file:io", "src/net/io.ts"),
    codeFile("file:version", "src/core/version.ts"), codeFile("file:where", "src/query/where.ts"),
  ]);
}

const seedIds = (graph: UnifiedCodeGraph, query: string, seedTerms?: string[]) =>
  queryUnifiedCodeGraph(graph, query, { intentMode: "code", ...(seedTerms ? { seedTerms } : {}) }).seeds.map((node) => node.id);

describe("extractContextSeedTerms", () => {
  const CASES: Array<[string, string[]]> = [
    ["Fix rounding of ledger totals", ["fix", "rounding", "ledger", "totals"]],
    ["the the rules and rules to me", ["rules"]],
    ["Show me the collapse rules to edit", ["show", "collapse", "rules", "edit"]],
    ["Where should I start? Orient me around ledger rounding.", ["start", "orient", "around", "ledger", "rounding"]],
    ["Change discountedTotal used by invoiceTotal and identify its relevant test",
      ["change", "discountedtotal", "used", "invoicetotal", "identify", "relevant", "test"]],
    ["Rename the `id` field", ["rename", "id", "field"]],
    ["Update io.ts", ["update", "io ts"]],
    ["Fix where.ts parsing", ["fix", "where", "where ts", "parsing"]],
    ["Edit `from` in from.txt", ["edit", "from", "from txt"]],
    ["check notes.json", ["check", "notes", "notes json"]],
    ["fix ui id bug", ["fix", "bug"]],
    ["e.g. the rules", ["rules"]],
    ["and/or the rules", ["rules"]],
  ];
  for (const [goal, expected] of CASES) {
    it(`${JSON.stringify(goal)} -> ${JSON.stringify(expected)}`, () => {
      expect(extractContextSeedTerms(goal)).toEqual(expected);
    });
  }

  it("function-word-only, missing and blank goals give no terms", () => {
    for (const goal of ["What is it about?", "and the to me", undefined, "", "   "]) {
      expect(extractContextSeedTerms(goal), String(goal)).toEqual([]);
    }
  });

  it("is deterministic, lowercase and deduplicated in first-occurrence order", () => {
    const goal = "Ledger LEDGER totals ledger Totals `ID` `id`";
    expect(extractContextSeedTerms(goal)).toEqual(["ledger", "totals", "id"]);
    expect(extractContextSeedTerms(goal)).toEqual(extractContextSeedTerms(goal));
  });
});

describe("the opt-in seed-term seam leaves default query behaviour unchanged", () => {
  const QUERY = "Show me the collapse rules to edit";

  it("omitted or undefined options keep the default tokenizer (weak function-word matches included)", () => {
    const graph = wordGraph();
    const omitted = queryUnifiedCodeGraph(graph, QUERY);
    expect(queryUnifiedCodeGraph(graph, QUERY, {})).toEqual(omitted);
    expect(queryUnifiedCodeGraph(graph, QUERY, { seedTerms: undefined })).toEqual(omitted);
    expect(findGraphSeedNodes(graph, QUERY)).toEqual(omitted.seeds);
    expect(resolveGraphSeedNodes(graph, QUERY).seeds).toEqual(omitted.seeds);
    // The default tokenizer still credits "the"/"me"/"to"/"it" substrings: every file is a seed, collapseRules first.
    expect(omitted.seeds.map((node) => node.id)[0]).toBe("file:collapse");
    expect([...omitted.seeds.map((node) => node.id)].sort()).toEqual(["file:collapse", "file:meter", "file:palette", "file:toggle"]);
  });

  it("explicit default tokens rank exactly like omitted terms (the seam itself is neutral)", () => {
    const graph = wordGraph();
    for (const mode of ["code", "docs", "balanced"] as const) {
      expect(rankGraphNodesForQueryIntent(graph.nodes, QUERY, mode, tokenizeGraphPathSeedQuery(QUERY)))
        .toEqual(rankGraphNodesForQueryIntent(graph.nodes, QUERY, mode));
    }
    for (const node of graph.nodes) {
      expect(scoreGraphNodeForQueryIntent(node, QUERY, 10, "balanced", tokenizeGraphPathSeedQuery(QUERY)))
        .toEqual(scoreGraphNodeForQueryIntent(node, QUERY, 10, "balanced"));
    }
  });

  it("an override replaces the terms; an explicitly empty override means no lexical evidence, not a fallback", () => {
    const graph = wordGraph();
    expect(seedIds(graph, QUERY, ["show", "collapse", "rules", "edit"])).toEqual(["file:collapse"]);
    const empty = queryUnifiedCodeGraph(graph, QUERY, { intentMode: "code", seedTerms: [] });
    expect(empty.seeds).toEqual([]);
    expect(empty.intent.codeResultCount).toBe(0);
    // The query string still drives mode/shape inference: the same intent summary fields as the default call.
    const omitted = queryUnifiedCodeGraph(graph, QUERY, { intentMode: "code" });
    expect(empty.intent.effectiveMode).toBe(omitted.intent.effectiveMode);
    expect(empty.intent.inferredQueryShape).toBe(omitted.intent.inferredQueryShape);
  });

  it("repeated terms change the default ranking but not an override's ranking", () => {
    const graph = graphOf([codeFile("file:sync-queue", "src/core/syncQueue.ts"),
      { id: "sym:ledger-totals", kind: "symbol", label: "ledgerTotals", path: "src/ledger/totals.ts" }]);
    const query = "sync sync sync sync ledger totals";
    const ranked = (terms?: string[]) => rankGraphNodesForQueryIntent(graph.nodes, query, "code", terms).ranked.map((entry) => entry.node.id);
    expect(ranked()).toEqual(["file:sync-queue", "sym:ledger-totals"]);
    expect(ranked(["sync", "ledger", "totals"])).toEqual(["sym:ledger-totals", "file:sync-queue"]);
  });

  it("the term-dependent balanced keyword-only penalty uses the same overridden terms", () => {
    const node = codeFile("file:ledger", "src/ledger/totals.ts");
    // Default tokens include "the", which the label/path lacks, so no keyword-only penalty; the cleaned terms all occur.
    expect(scoreGraphNodeForQueryIntent(node, "the ledger totals", 12, "balanced").penalties).toEqual([]);
    expect(scoreGraphNodeForQueryIntent(node, "the ledger totals", 12, "balanced", ["ledger", "totals"]).penalties)
      .toEqual(["keyword_only_penalty"]);
  });

  it("graph:path candidate ranking does not use the seam", () => {
    const graph = wordGraph();
    expect(rankGraphNodeCandidates(graph, "collapseRules.ts", 1)[0]?.node.id).toBe("file:collapse");
  });
});

describe("context terms keep explicit short identifiers and filenames", () => {
  it("a code-marked `id` survives; a substring inside a longer name still matches (documented limit)", () => {
    const graph = shortGraph();
    const goal = "Rename the `id` field";
    expect(seedIds(graph, goal, extractContextSeedTerms(goal))).toEqual(["sym:record-id", "file:provider"]);
  });

  it("io.ts is matched as a filename phrase, not by the bare `io`/`ts` substrings the default tokenizer uses", () => {
    const graph = shortGraph();
    const goal = "Update io.ts";
    expect(seedIds(graph, goal, extractContextSeedTerms(goal))).toEqual(["file:io"]);
    // Default tokens "io" and "ts" also credit version.ts ("io" inside "version") and every other .ts file.
    expect(seedIds(graph, goal)).toEqual(expect.arrayContaining(["file:io", "file:version"]));
  });

  it("a filename containing a function word keeps that word", () => {
    const graph = shortGraph();
    const goal = "Fix where.ts parsing";
    expect(seedIds(graph, goal, extractContextSeedTerms(goal))).toEqual(["file:where"]);
  });
});
