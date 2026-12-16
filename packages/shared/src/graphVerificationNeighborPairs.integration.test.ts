/**
 * Direct test pairing through the goal context pack (JSON and Markdown). The pack's read-first files come from its own seed
 * selection; the verification plan adds recorded direct-import pairs to likelyTests (front) and likelyFiles (tail). Budget
 * cases observe the existing character-budget trimming rather than assuming a boundary. Goal-less outputs with disjoint
 * likely lists are pinned as SHA-256 digests for each format. Packs with a goal
 * use context-weighted matching, so their verification-off output is checked through explicit read-first expectations
 * instead of a whole-output digest. Fixtures are neutral synthetic graphs.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphEdge, UnifiedCodeGraphNode } from "./codeGraph.js";
import {
  buildGraphAgentContextPack,
  GraphContextBudgetError,
  renderGraphAgentContextMarkdown,
  type GraphAgentContextPack,
  type GraphAgentContextPackOptions,
} from "./graphAgentContextPack.js";

const ROOT = "C:\\Users\\demo\\project";
/** Path terms: ledger, rounding, totals. */
const GOAL = "ledger rounding totals";
const ROUNDING = "src/ledger/rounding.ts";
const TOTALS = "src/ledger/roundingTotals.ts";
const ROUNDING_TEST = "src/ledger/rounding.test.ts";
const PRECISION = "src/money/precision.ts";
const BALANCE_TEST = "src/qa/balance.test.ts";
const VIEW = "src/ui/view.ts";
const MARKDOWN = { renderForBudget: renderGraphAgentContextMarkdown, budgetRepresentation: "Markdown" } as const;

/** SHA-256 of goal-less outputs after removing test paths from likelyFiles. */
const NO_GOAL_DIGESTS: Record<string, string> = {
  JSON: "4374B63096708783E4CA89EB898F14A16D17C3AB35DD938962CE0512790B8678",
  Markdown: "76073DD59A775897707C728A8DF26ED973D8851C280FCDE6FEDFDF8470FD5287",
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function file(path: string): UnifiedCodeGraphNode {
  return { id: `file:${path}`, kind: "code_file", label: path.split("/").pop() ?? path, path };
}

function imports(from: string, to: string): UnifiedCodeGraphEdge {
  return {
    id: `edge:${from}->${to}`, sourceNodeId: `file:${from}`, targetNodeId: `file:${to}`, kind: "depends_on", provenance: "extracted",
    metadata: { scannerRelation: "module_dependency", scannerResolution: "semantic" },
  };
}

/** A ledger implementation and its own test (both goal matches), a reserved three-term file, and two goal-neutral paired files. */
function ledgerGraph(): UnifiedCodeGraph {
  return deepFreeze({
    schemaVersion: "1", workspaceRoot: ROOT, generatedAt: "2026-01-01T00:00:00.000Z", activeScannerIds: ["typescript"], diagnostics: [],
    nodes: [
      file(ROUNDING), { id: "sym:roundLedgerTotals", kind: "symbol", label: "roundLedgerTotals (function)", path: ROUNDING },
      file(TOTALS), file(ROUNDING_TEST), { id: "sym:roundingCase", kind: "symbol", label: "roundingLedgerTotalsCase (function)", path: ROUNDING_TEST },
      file(PRECISION), file(BALANCE_TEST), file(VIEW),
    ],
    edges: [imports(BALANCE_TEST, ROUNDING), imports(ROUNDING_TEST, ROUNDING), imports(ROUNDING_TEST, PRECISION)],
  });
}

function build(options: GraphAgentContextPackOptions, graph = ledgerGraph()) {
  return buildGraphAgentContextPack(graph, { goal: GOAL, intent: "general", includeVerification: true, redactRoot: true, budget: 1_000_000, ...options });
}

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").toUpperCase();
const readFirstPaths = (pack: GraphAgentContextPack) => pack.readFirstNodes.map((node) => node.path);
const actionable = (pack: GraphAgentContextPack) =>
  new Set([...readFirstPaths(pack), ...(pack.taskVerification?.likelyFiles ?? []), ...(pack.taskVerification?.likelyTests ?? [])]);

/**
 * Context-weighted read-first of the goal pack, derived by hand: N = 6 files; ledger, rounding and totals each occur in three
 * files (rounding.ts with its symbol, roundingTotals.ts, rounding.test.ts with its symbol), weight 8; names x2, directories
 * x1. Both symbols carry all three terms as names (48), roundingTotals.ts the rounding and totals stem with the ledger
 * directory (40), rounding.test.ts and rounding.ts the rounding stem with the ledger directory (24); code mode adds 20. Ties
 * order by label: "roundingLedgerTotalsCase (function)" < "roundLedgerTotals (function)" and rounding.test.ts < rounding.ts.
 * File-diverse selection admits the three files' best nodes, then fills the two spare slots in rank order.
 */
const WEIGHTED_READ_FIRST_IDS = ["sym:roundingCase", "sym:roundLedgerTotals", `file:${TOTALS}`, `file:${ROUNDING_TEST}`, `file:${ROUNDING}`];
const WEIGHTED_READ_FIRST_PATHS = [ROUNDING_TEST, ROUNDING, TOTALS, ROUNDING_TEST, ROUNDING];

describe("direct test pairing in the goal context pack", () => {
  it("setup: the pack's own read-first selection holds the ledger implementation and its test", () => {
    const paths = readFirstPaths(build({}));
    expect(paths).toContain(ROUNDING);
    expect(paths).toContain(ROUNDING_TEST);
    expect(paths).not.toContain(BALANCE_TEST);
    expect(paths).not.toContain(PRECISION);
  });

  it("with a generous budget, JSON and Markdown show the same paired paths and read-first is not reordered", () => {
    const pack = build({});
    const markdownPack = build(MARKDOWN);
    const verification = pack.taskVerification!;
    // Path-ranked by the candidate path only (context-weighted, weight 8 per term, name x2, directory x1): roundingTotals 40
    // (rounding, totals, ledger), then rounding 24 (rounding, ledger); tests: rounding.test 24 in the test lane.
    expect(verification.likelyTests).toEqual([BALANCE_TEST, ROUNDING_TEST]);
    expect(verification.likelyFiles).toEqual([TOTALS, ROUNDING, PRECISION]);
    expect(markdownPack.taskVerification?.likelyTests).toEqual(verification.likelyTests);
    expect(markdownPack.taskVerification?.likelyFiles).toEqual(verification.likelyFiles);
    const markdown = renderGraphAgentContextMarkdown(markdownPack);
    expect(markdown).toContain(`- test: \`${BALANCE_TEST}\``);
    expect(markdown).toContain(`- \`${PRECISION}\``);
    expect(pack.readFirstNodes).toEqual(build({ includeVerification: false }).readFirstNodes);
    expect(pack.readFirstNodes).toEqual(markdownPack.readFirstNodes);
    const json = JSON.stringify(pack);
    expect(json).toContain(`"${BALANCE_TEST}"`);
    for (const needle of [ROOT, ROOT.replace(/\\/g, "/"), ROOT.replace(/\\/g, "\\\\")]) {
      expect(json, needle).not.toContain(needle);
      expect(markdown, needle).not.toContain(needle);
    }
  });

  it("a verification-off goal pack has the weighted read-first, no verification, JSON/Markdown agreement and repeatable output", () => {
    const off = build({ includeVerification: false });
    const offMarkdownPack = build({ includeVerification: false, ...MARKDOWN });
    expect(off.taskVerification).toBeUndefined();
    expect(offMarkdownPack.taskVerification).toBeUndefined();
    expect(off.readFirstNodes.map((node) => node.id)).toEqual(WEIGHTED_READ_FIRST_IDS);
    expect(readFirstPaths(off)).toEqual(WEIGHTED_READ_FIRST_PATHS);
    expect(offMarkdownPack.readFirstNodes).toEqual(off.readFirstNodes);
    const markdown = renderGraphAgentContextMarkdown(offMarkdownPack);
    const readFirstSection = markdown.split("\n## Read first\n")[1]!.split("\n\n")[0]!.split("\n");
    expect(readFirstSection.map((line) => /\(`([^`]+)`\)/.exec(line)?.[1])).toEqual(WEIGHTED_READ_FIRST_PATHS);
    expect(JSON.stringify(build({ includeVerification: false }))).toBe(JSON.stringify(off));
    expect(renderGraphAgentContextMarkdown(build({ includeVerification: false, ...MARKDOWN }))).toBe(markdown);
    // Verification does not change read-first.
    expect(build({}).readFirstNodes).toEqual(off.readFirstNodes);
    expect(build(MARKDOWN).readFirstNodes).toEqual(off.readFirstNodes);
  });

  for (const [label, goal] of [["no-goal", undefined], ["whitespace-goal", "   "]] as const) {
    it(`${label} verification JSON has separate, repeatable likely lists`, () => {
      const pack = build({ goal });
      expect(pack.taskVerification?.likelyTests).toEqual([ROUNDING_TEST, BALANCE_TEST]);
      expect(pack.taskVerification?.likelyFiles).not.toContain(ROUNDING_TEST);
      expect(pack.taskVerification?.likelyFiles).not.toContain(BALANCE_TEST);
      expect(digest(JSON.stringify(pack))).toBe(NO_GOAL_DIGESTS.JSON);
      expect(JSON.stringify(build({ goal }))).toBe(JSON.stringify(pack));
    });

    it(`${label} verification Markdown preserves the separated-list output`, () => {
      expect(digest(renderGraphAgentContextMarkdown(build({ goal, ...MARKDOWN })))).toBe(NO_GOAL_DIGESTS.Markdown);
    });
  }
});

describe("direct test pairing under tight JSON and Markdown budgets", () => {
  for (const [representation, extra, render] of [
    ["JSON", {}, (pack: GraphAgentContextPack) => JSON.stringify(pack)],
    ["Markdown", MARKDOWN, renderGraphAgentContextMarkdown],
  ] as const) {
    it(`${representation}: every produced pack fits, reserved paths never vanish silently, and the appended file is trimmed first`, () => {
      const generous = build({ ...extra });
      const fullFiles = generous.taskVerification!.likelyFiles;
      expect(fullFiles[fullFiles.length - 1]).toBe(PRECISION);
      expect(generous.reservedCriticalPaths).toContain(TOTALS);
      const start = render(generous).length;
      let produced = 0;
      let refused = 0;
      let appendedTrimmed = 0;
      for (let budget = start; budget >= 200; budget -= 20) {
        let pack: GraphAgentContextPack;
        try {
          pack = build({ ...extra, budget });
        } catch (error) {
          expect(error, `budget ${budget}`).toBeInstanceOf(GraphContextBudgetError);
          refused += 1;
          continue;
        }
        produced += 1;
        expect(render(pack).length, `budget ${budget}`).toBeLessThanOrEqual(budget);
        const present = actionable(pack);
        const lostWarning = (pack.coverageWarnings ?? []).find((warning) => warning.code === "critical_path_truncated");
        for (const reserved of pack.reservedCriticalPaths) {
          expect(present.has(reserved) || Boolean(lostWarning?.detail.includes(reserved)), `budget ${budget}: ${reserved}`).toBe(true);
        }
        const files = pack.taskVerification?.likelyFiles ?? [];
        if (files.length < fullFiles.length) {
          // Trimming removes likely files from the tail: the appended file goes before any path-ranked member.
          expect(files, `budget ${budget}`).not.toContain(PRECISION);
          expect(pack.truncatedPaths ?? [], `budget ${budget}`).toContain(PRECISION);
          appendedTrimmed += 1;
        }
      }
      expect(produced).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
      expect(appendedTrimmed).toBeGreaterThan(0);
    });
  }
});
