/**
 * Incidental test requests in context goals. A goal such as "how does X work, and which tests cover it?" asks for tests; the
 * standalone prose word "tests" is not evidence about the implementation topic. When a goal pack includes the verification
 * lists (includeVerification, where likely tests are a separate projection), its read-first seeds and the plan's likely
 * files therefore do not count it, so a file is not outranked by its own test on that word alone. The word is kept when the
 * remaining terms give no actual candidate positive lexical relevance: a lens-eligible seed candidate, or a likely-file path.
 * Likely tests keep their terms and scoring; packs without the verification lists keep their seeds. Explicit, code-marked,
 * compound, filename or path references, test-only goals, spec/specs, tested/testing and the legacy substring scorer are
 * unchanged.
 *
 * Fixtures are neutral synthetic graphs. Expected orders are derived by hand from graphContextTermMatch.ts
 * (weight = round(5 * (1 + ln((N + 1) / (df + 1)))) over N distinct files; name x2, directory x1; "tests" folds to "test"),
 * graphQueryIntent.ts (code mode +20; ties by label) and graphVerificationPlan.ts (score, matched terms, read-first, path).
 * Main fixture: N = 11; df(retry) = 7 (weight 7), df(test) = 8 (weight 6), df(backoff) = 1 (weight 14).
 */
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphEdge, UnifiedCodeGraphNode } from "./codeGraph.js";
import { buildGraphAgentContextPack, GraphContextBudgetError, type GraphAgentContextPackOptions } from "./graphAgentContextPack.js";
import { queryUnifiedCodeGraph } from "./graphQueryEngine.js";
import { rankGraphNodesForQueryIntent, withoutIncidentalTestRequest } from "./graphQueryIntent.js";
import { buildTaskVerificationPlan } from "./graphVerificationPlan.js";

const IMPL = "src/net/retry.js";
const TWIN = "tests/net/retry.test.js";
const BACKOFF = "src/net/backoff.js";
const FLOW = "tests/integration/flow.test.js";
const RETRY_TESTS = [TWIN, "tests/net/retryJitter.test.js", "tests/net/retryLimits.test.js", "tests/net/retryPolicy.test.js",
  "tests/net/retryQueue.test.js", "tests/net/retryTimer.test.js"];
const MAIN_PATHS = [IMPL, BACKOFF, ...RETRY_TESTS, FLOW, "src/ui/view.js", "tests/ui/view.test.js"];

/** Incidental prose request for tests. */
const GOAL = "How does the retry backoff work, and which tests cover it?";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function file(path: string): UnifiedCodeGraphNode {
  return { id: `file:${path}`, kind: "code_file", label: path.split("/").pop()!, path };
}

function imports(from: string, to: string): UnifiedCodeGraphEdge {
  return {
    id: `edge:${from}->${to}`, sourceNodeId: `file:${from}`, targetNodeId: `file:${to}`, kind: "depends_on", provenance: "extracted",
    metadata: { scannerRelation: "module_dependency", scannerResolution: "semantic" },
  };
}

function graphOf(nodes: UnifiedCodeGraphNode[], edges: UnifiedCodeGraphEdge[] = []): UnifiedCodeGraph {
  return deepFreeze({
    schemaVersion: "1", workspaceRoot: "/workspace", generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], diagnostics: [], nodes, edges,
  });
}

/** The twin and an unrelated integration test import the implementation. */
function mainGraph(order: "forward" | "reverse" = "forward"): UnifiedCodeGraph {
  const nodes = MAIN_PATHS.map(file);
  return graphOf(order === "forward" ? nodes : [...nodes].reverse(), [imports(TWIN, IMPL), imports(FLOW, IMPL)]);
}

function pack(graph: UnifiedCodeGraph, goal: string | undefined, options: Partial<GraphAgentContextPackOptions> = {}) {
  return buildGraphAgentContextPack(graph, { goal, intent: "general", includeVerification: true, budget: 1_000_000, ...options });
}

function readFirstPaths(graph: UnifiedCodeGraph, goal: string) {
  return pack(graph, goal).readFirstNodes.map((node) => node.path);
}

function plan(graph: UnifiedCodeGraph, goal: string, readFirst: string[] = []) {
  return buildTaskVerificationPlan({ graph, goal, readFirstPaths: readFirst, forcedGoalIntent: "general", pathScoring: "context-weighted" });
}

function before(list: readonly (string | undefined)[], first: string, second: string) {
  const firstIndex = list.indexOf(first);
  const secondIndex = list.indexOf(second);
  return firstIndex >= 0 && (secondIndex < 0 || firstIndex < secondIndex);
}

describe("withoutIncidentalTestRequest (pure policy)", () => {
  const terms = Object.freeze(["retry", "work", "tests", "cover"]);

  it("drops the exact bare request word and leaves the input untouched", () => {
    expect(withoutIncidentalTestRequest("How does retry work, and which tests cover it?", terms)).toEqual(["retry", "work", "cover"]);
    expect(withoutIncidentalTestRequest("Which TESTS? cover retry work", ["tests", "cover", "retry", "work"])).toEqual(["cover", "retry", "work"]);
    expect(withoutIncidentalTestRequest("(test) the retry work", ["test", "retry", "work"])).toEqual(["retry", "work"]);
    expect(terms).toEqual(["retry", "work", "tests", "cover"]);
  });

  it("returns the same terms when there is nothing to drop", () => {
    const plain = ["retry", "work"];
    expect(withoutIncidentalTestRequest("How does retry work?", plain)).toBe(plain);
    expect(withoutIncidentalTestRequest(undefined, terms)).toBe(terms);
    expect(withoutIncidentalTestRequest("   ", terms)).toBe(terms);
  });

  it("keeps the word for code-marked, compound, filename and path references, also when mixed with prose", () => {
    for (const goal of ["Which `tests` cover retry work?", "Which 'tests' cover retry work?", "retry work in the e2e-test suite",
      "retry work in test_utils", "Why does tests/net/retry.test.js time out?", "fix retry.test.js work",
      "Which tests cover the `test` helper for retry work?"]) {
      expect(withoutIncidentalTestRequest(goal, terms)).toBe(terms);
    }
  });

  it("treats a backtick or quote span across whitespace, or an unbalanced mark, as an explicit reference", () => {
    for (const goal of ["Why does `test === retry` fail, and which tests cover it?", 'Is "retry tests" the right wording for work?',
      "Is the `test helper for retry work flaky?", "Which tests cover the `assert(test)` call in retry work?"]) {
      expect(withoutIncidentalTestRequest(goal, terms)).toBe(terms);
    }
    // An apostrophe that opens no span containing the word leaves the prose request incidental.
    expect(withoutIncidentalTestRequest("Don't skip the tests for retry work", terms)).toEqual(["retry", "work", "cover"]);
  });

  it("keeps the word when the caller finds no evidence for the remaining terms, or nothing would remain", () => {
    const seen: string[][] = [];
    const none = (retained: readonly string[]) => { seen.push([...retained]); return false; };
    expect(withoutIncidentalTestRequest("Which tests exist?", ["tests", "exist"], none)).toEqual(["tests", "exist"]);
    expect(seen).toEqual([["exist"]]);
    expect(withoutIncidentalTestRequest("tests", ["tests"])).toEqual(["tests"]);
  });

  it("never drops spec/specs, tested/testing or multi-word phrase terms", () => {
    const others = ["specs", "spec", "tested", "testing", "retry test js"];
    expect(withoutIncidentalTestRequest("Which specs spec tested testing cover retry.test.js?", others)).toBe(others);
    expect(withoutIncidentalTestRequest("which tests cover it, see retry.test.js", ["tests", "retry test js"])).toEqual(["tests", "retry test js"]);
  });
});

describe("an incidental request for tests is not implementation-topic evidence", () => {
  it("likely files rank the two implementation paths and leave tests in their own list", () => {
    const result = plan(mainGraph(), GOAL);
    expect(result.likelyFiles).toEqual([BACKOFF, IMPL]);
    expect(result.likelyTests[0]).toBe(TWIN);
  });

  it("read-first seeds admit the implementation instead of five test files", () => {
    // Code mode: backoff 48; retry.js and the retry tests tie at 34 and order by label ("retry.js" < "retry.test.js").
    expect(readFirstPaths(mainGraph(), GOAL)).toEqual([BACKOFF, IMPL, TWIN, "tests/net/retryJitter.test.js", "tests/net/retryLimits.test.js"]);
  });

  it("end to end, the read-first implementation pairs with its importing test, which then leads likely tests", () => {
    const verification = pack(mainGraph(), GOAL).taskVerification!;
    expect(verification.likelyFiles.slice(0, 2)).toEqual([BACKOFF, IMPL]);
    // The twin is itself read-first, so the integration test that imports retry.js is the paired test placed first.
    expect(verification.likelyTests[0]).toBe(FLOW);
  });
});

describe("likely-test scoring is unchanged", () => {
  it("keeps the request word at fixed read-first paths", () => {
    // Retry tests 26 (retry 14 + test 12), flow and view tests 12 (test only); ties by path.
    const expected = [...RETRY_TESTS, FLOW, "tests/ui/view.test.js"];
    expect(plan(mainGraph(), GOAL).likelyTests).toEqual(expected);
    expect(plan(mainGraph(), "How does the retry backoff work, and which `tests` cover it?").likelyTests).toEqual(expected);
  });
});

describe("references to tests that are not incidental prose keep their credit", () => {
  it("a code-marked `tests` keeps the current order", () => {
    const goal = "How does the retry backoff work, and which `tests` cover it?";
    expect(plan(mainGraph(), goal).likelyTests[0]).toBe(TWIN);
    expect(readFirstPaths(mainGraph(), goal)).not.toContain(IMPL);
  });

  it("an explicit test path leads likely tests and does not enter likely files", () => {
    const result = plan(mainGraph(), "Why does tests/net/retry.test.js time out in the backoff?");
    expect(result.likelyTests[0]).toBe(TWIN);
    expect(result.likelyFiles).not.toContain(TWIN);
  });

  it("a compound test reference still ranks the relevant test", () => {
    const result = plan(mainGraph(), "How does the retry backoff work in the e2e-test suite?");
    expect(result.likelyTests[0]).toBe(TWIN);
    expect(result.likelyFiles).not.toContain(TWIN);
  });

  it("a code-marked literal `test` identifier stays a seed", () => {
    const graph = graphOf([
      file("src/net/harness.js"), { id: "sym:test", kind: "symbol", label: "test", path: "src/net/harness.js" },
      file(IMPL), file(TWIN), file("src/ui/view.js"),
    ]);
    const ids = pack(graph, "Where is the `test` helper for retry defined?").readFirstNodes.map((node) => node.id);
    expect(ids).toContain("sym:test");
  });

  it("a test-only goal keeps its test relevance (no other matching term)", () => {
    for (const goal of ["Which tests exist?", "tests"]) {
      const paths = readFirstPaths(mainGraph(), goal);
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.every((path) => path?.startsWith("tests/"))).toBe(true);
    }
  });
});

describe("words outside the exact test/tests request are unchanged", () => {
  it("spec/specs keep their credit", () => {
    const graph = graphOf([file(IMPL), file("tests/net/retry.spec.js"), file("src/ui/view.js")]);
    const result = plan(graph, "How does retry work, and which specs cover it?");
    expect(result.likelyTests).toEqual(["tests/net/retry.spec.js"]);
    expect(result.likelyFiles).toEqual([IMPL]);
  });

  it("tested/testing never matched test paths, so the implementation already leads", () => {
    for (const goal of ["Where is the retry backoff tested?", "How is retry backoff testing done?", "How does the retry backoff work?"]) {
      expect(plan(mainGraph(), goal).likelyFiles).toEqual([BACKOFF, IMPL]);
    }
  });
});

describe("legacy and structural guarantees", () => {
  it("the legacy substring scorers still credit the request word", () => {
    const ranked = rankGraphNodesForQueryIntent(mainGraph().nodes, GOAL, "code").ranked.map((entry) => entry.node.path);
    expect(before(ranked, TWIN, IMPL)).toBe(true);
    const substringPlan = buildTaskVerificationPlan({ graph: mainGraph(), goal: GOAL, readFirstPaths: [], forcedGoalIntent: "general" });
    expect(substringPlan.likelyFiles).toEqual([BACKOFF, IMPL]);
    expect(substringPlan.likelyTests[0]).toBe(TWIN);
    const seeds = queryUnifiedCodeGraph(mainGraph(), GOAL, { budget: 16, intentMode: "code" }).seeds.map((node) => node.path);
    expect(before(seeds, TWIN, IMPL)).toBe(true);
  });

  it("results do not depend on node order", () => {
    const forward = pack(mainGraph("forward"), GOAL);
    const reverse = pack(mainGraph("reverse"), GOAL);
    expect(reverse.readFirstNodes.map((node) => node.id)).toEqual(forward.readFirstNodes.map((node) => node.id));
    expect(reverse.taskVerification?.likelyFiles).toEqual(forward.taskVerification?.likelyFiles);
    expect(reverse.taskVerification?.likelyTests).toEqual(forward.taskVerification?.likelyTests);
  });

  it("a goal-less pack still uses the orientation path", () => {
    const goalless = pack(mainGraph(), undefined);
    expect(goalless.goal).toBeUndefined();
    expect(pack(mainGraph(), undefined).readFirstNodes).toEqual(goalless.readFirstNodes);
  });

  it("a budget too small for the protected content still refuses honestly", () => {
    expect(() => pack(mainGraph(), GOAL, { budget: 300 })).toThrow(GraphContextBudgetError);
  });
});

describe("seed suppression needs the verification projection", () => {
  it("without the verification lists the weighted seeds keep the request word (main fixture)", () => {
    const withoutVerification = pack(mainGraph(), GOAL, { includeVerification: false });
    expect(withoutVerification.taskVerification).toBeUndefined();
    // Code mode with every term: backoff 48, the six retry tests 46 (retry 14 + test 12), retry.js 34; label order.
    expect(withoutVerification.readFirstNodes.map((node) => node.path))
      .toEqual([BACKOFF, TWIN, "tests/net/retryJitter.test.js", "tests/net/retryLimits.test.js", "tests/net/retryPolicy.test.js"]);
    expect(readFirstPaths(mainGraph(), GOAL)).toEqual([BACKOFF, IMPL, TWIN, "tests/net/retryJitter.test.js", "tests/net/retryLimits.test.js"]);
  });
});

/**
 * Outside-lens topic evidence. N = 4 files; roundledgertotals occurs only in the src symbol's label (df 1, weight 10), test in
 * the two test files (df 2, weight 8). Seed terms: fix, roundledgertotals, test.
 */
const LEDGER_IMPL = "src/ledger/rounding.js";
const LEDGER_TEST = "tests/ledger/rounding.test.js";
const CLOCK_TEST = "tests/core/clock.test.js";
const LEDGER_SYMBOL: UnifiedCodeGraphNode = { id: "sym:round-ledger-totals", kind: "symbol", label: "roundLedgerTotals (function)", path: LEDGER_IMPL };
const LEDGER_GOAL = "Fix roundLedgerTotals and its test";

function ledgerGraph(order: "forward" | "reverse" = "forward"): UnifiedCodeGraph {
  const nodes = [file(LEDGER_IMPL), LEDGER_SYMBOL, file(LEDGER_TEST), file(CLOCK_TEST), file("src/ui/view.js")];
  return graphOf(order === "forward" ? nodes : [...nodes].reverse());
}

describe("the fallback checks actual candidates, not global evidence", () => {
  it("an explicit tests lens keeps the request word when only an outside-lens symbol matches the topic", () => {
    // Lens candidates are the two test files; without "test" none is relevant, so every term is kept: both 16 + 20, label order.
    for (const order of ["forward", "reverse"] as const) {
      expect(pack(ledgerGraph(order), LEDGER_GOAL, { lens: "tests" }).readFirstNodes.map((node) => node.id))
        .toEqual([`file:${CLOCK_TEST}`, `file:${LEDGER_TEST}`]);
    }
  });

  it("the implicit scope seeds the named implementation and the requested test stays actionable in likely tests", () => {
    for (const order of ["forward", "reverse"] as const) {
      const scoped = pack(ledgerGraph(order), LEDGER_GOAL);
      expect(scoped.lens).toBe("all");
      expect(scoped.readFirstNodes.map((node) => node.id)).toEqual([LEDGER_SYMBOL.id]);
      // Likely tests keep the request word (16 each, path order); no import edge, so no pairing.
      expect(scoped.taskVerification!.likelyTests).toEqual([CLOCK_TEST, LEDGER_TEST]);
      // No non-test path matches roundledgertotals (only the symbol label does).
      expect(scoped.taskVerification!.likelyFiles).toEqual([]);
    }
  });

  it("without the verification lists the implicit scope keeps the requested test read-first", () => {
    // Symbol 20 + 20; both tests 16 + 20, label order.
    expect(pack(ledgerGraph(), LEDGER_GOAL, { includeVerification: false }).readFirstNodes.map((node) => node.id))
      .toEqual([LEDGER_SYMBOL.id, `file:${CLOCK_TEST}`, `file:${LEDGER_TEST}`]);
  });

  it("likely files keep the request word when a remaining term matches only a symbol label", () => {
    // quota occurs only in the computeQuota label; the implementation under test/ is support code, not a test file.
    const support = "src/billing/test/engine.js";
    const graph = graphOf([
      file(support), { id: "sym:compute-quota", kind: "symbol", label: "computeQuota (function)", path: support },
      file("tests/billing/engine.test.js"), file("tests/ui/view.test.js"), file("src/ui/view.js"),
    ]);
    const goal = "Where is the quota computed, and which tests cover it?";
    expect(plan(graph, goal).likelyFiles).toEqual([support]);
    const quotaPack = pack(graph, goal);
    expect(quotaPack.readFirstNodes.map((node) => node.id)).toEqual(["sym:compute-quota"]);
    expect(quotaPack.taskVerification!.likelyFiles).toEqual([support]);
    expect(quotaPack.taskVerification!.likelyTests).toEqual(["tests/billing/engine.test.js", "tests/ui/view.test.js"]);
  });

  it("likely files keep the request word when no other term matches any candidate", () => {
    // "cover" matches nothing. The path with test support is the only implementation match.
    const support = "src/net/test/harness.js";
    const result = plan(graphOf([...mainGraph().nodes, file(support)]), "Which tests cover this?");
    expect(result.likelyFiles).toEqual([support]);
    expect(result.likelyTests).toEqual([FLOW, ...RETRY_TESTS, "tests/ui/view.test.js"]);
  });

  it("a code-marked fragment across whitespace keeps the current order", () => {
    const goal = "Why does `test === retry` hold in the backoff?";
    expect(plan(mainGraph(), goal).likelyTests[0]).toBe(TWIN);
    expect(readFirstPaths(mainGraph(), goal)).not.toContain(IMPL);
  });
});
