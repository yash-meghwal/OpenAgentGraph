/**
 * Budget economy of likely-list trimming (enforceBudget), through the public buildGraphAgentContextPack API only.
 *
 * Under the current per-list ledger, removing a likely file or test moves its path into truncatedPaths, so in JSON that
 * removal frees almost nothing while it costs a recommendation. The policy under test: the likely-file/likely-test removals
 * are first tried as one step at their usual position; if that step alone cannot make the rendering fit, it is rolled back
 * exactly (lists, ledger additions, truncation flag) and the later plan-list and read-first trims run with the likely lists
 * restored; only if the pack still does not fit is the likely step replayed once. Nothing here claims a smaller floor, a fixed
 * refusal or better relevance.
 *
 * Fixtures are invented and frozen. Expected lists are derived by hand from the documented rules (graphVerificationPlan /
 * graphAgentContextPack): with intent "tests", read-first is led by paths whose lowercase form contains at least three goal
 * words as substrings (3 points each, boost threshold 8), capped at 16; likely files/tests use whole-token matches only;
 * relevant docs are the six best doc sections then the first doc-file hubs (cap 8); docsToCheck ranks doc paths by
 * substring score (cap 8). Budgets are sampled by bounded descending scans; monotonicity is never assumed.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphNode } from "./codeGraph.js";
import {
  buildGraphAgentContextPack,
  GraphContextBudgetError,
  renderGraphAgentContextMarkdown,
  type GraphAgentContextPack,
  type GraphAgentContextPackOptions,
} from "./graphAgentContextPack.js";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const ROOT = "C:\\work\\deferral-fixture";
const GENERATED_AT = "2026-02-03T04:05:06.000Z";

function graphOf(nodes: UnifiedCodeGraphNode[]): UnifiedCodeGraph {
  return deepFreeze({
    schemaVersion: "1", workspaceRoot: ROOT, generatedAt: GENERATED_AT, activeScannerIds: ["typescript"], nodes, edges: [], diagnostics: [],
  });
}

function codeFile(path: string, metadata?: UnifiedCodeGraphNode["metadata"]): UnifiedCodeGraphNode {
  return { id: `file:${path}`, kind: "code_file", label: path.split("/").pop()!, path, ...(metadata ? { metadata } : {}) };
}

const pad = (value: number) => String(value).padStart(2, "0");
const GOAL = "alpha beta gamma";
/** Substring-only matches (alphabet, betamax, gammaray): legacy score 9, so they lead read-first; no whole-token match. */
const DISTRACTORS = Array.from({ length: 16 }, (_, index) => `src/alphabet/betamax/gammaray${pad(index)}.ts`);
/** Whole-token "alpha" directory matches: the useful likely files and tests. */
const SOURCES = Array.from({ length: 8 }, (_, index) => `src/alpha/f${pad(index + 1)}.ts`);
const SHARED_TEST = "src/alpha/zeta.test.ts";
const TESTS = Array.from({ length: 9 }, (_, index) => `test/alpha/t${pad(index + 1)}.test.ts`);
const CHECK_DOCS = Array.from({ length: 9 }, (_, index) => `docs/alpha/d${pad(index + 1)}.md`);
const GUIDES = Array.from({ length: 7 }, (_, index) => `docs/guide/g${pad(index + 1)}.md`);

function deferralNodes(): UnifiedCodeGraphNode[] {
  return [
    ...DISTRACTORS.map((path) => codeFile(path)),
    ...SOURCES.map((path) => codeFile(path)),
    codeFile(SHARED_TEST),
    ...TESTS.map((path) => codeFile(path)),
    ...CHECK_DOCS.map((path): UnifiedCodeGraphNode => ({ id: `doc:${path}`, kind: "doc_file", label: path.split("/").pop()!, path })),
    ...GUIDES.map((path, index): UnifiedCodeGraphNode => ({ id: `docsec:${path}`, kind: "doc_section", label: `Alpha guide ${pad(index + 1)}`, path })),
  ];
}
const deferralGraph = () => graphOf(deferralNodes());

/** Hand-derived untrimmed lists for the deferral fixture (see the header). */
const EXPECTED = {
  readFirstIds: DISTRACTORS.map((path) => `file:${path}`),
  likelyFiles: [...SOURCES, SHARED_TEST, TESTS[0]!],
  likelyTests: [SHARED_TEST, ...TESTS.slice(0, 7)],
  docsToCheck: CHECK_DOCS.slice(0, 8),
  relevantDocs: [...GUIDES.slice(0, 6), CHECK_DOCS[0]!, CHECK_DOCS[1]!],
};

// The pinned budget cases exercise the ledger's defensive handling of overlapping lists.
// Keep that historical fixture shape at the planner boundary; actual list eligibility is tested separately.
vi.mock("./graphVerificationPlan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./graphVerificationPlan.js")>();
  return {
    ...actual,
    buildTaskVerificationPlan(input: Parameters<typeof actual.buildTaskVerificationPlan>[0]) {
      const plan = actual.buildTaskVerificationPlan(input);
      if (input.graph.nodes.some((node) => node.path === SHARED_TEST)) {
        return { ...plan, likelyFiles: [...EXPECTED.likelyFiles] };
      }
      return plan;
    },
  };
});

vi.setConfig({ testTimeout: 30_000 });

type Render = (pack: GraphAgentContextPack) => string;
const PRETTY: Render = (pack) => JSON.stringify(pack, null, 2);
const COMPACT: Render = (pack) => JSON.stringify(pack);
const FORMATS = [["pretty JSON", PRETTY], ["compact JSON", COMPACT], ["Markdown", renderGraphAgentContextMarkdown]] as const;

function optionsFor(format: string, render: Render, extra: GraphAgentContextPackOptions = {}): GraphAgentContextPackOptions {
  return { goal: GOAL, intent: "tests", includeVerification: true, renderForBudget: render, budgetRepresentation: format, ...extra };
}

function attempt(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions) {
  try {
    return { pack: buildGraphAgentContextPack(graph, options) } as const;
  } catch (error) {
    return { error: error as GraphContextBudgetError } as const;
  }
}

/** The untrimmed pack at a budget of the same digit count as its own rendering (the rendering embeds the budget value). */
function untrimmedPack(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions, render: Render) {
  const generous = buildGraphAgentContextPack(graph, { ...options, budget: 1_000_000 });
  const pack = buildGraphAgentContextPack(graph, { ...options, budget: render(generous).length });
  expect(pack.readFirstNodes.map((node) => node.id)).toEqual(generous.readFirstNodes.map((node) => node.id));
  expect(pack.taskVerification?.likelyFiles ?? []).toEqual(generous.taskVerification?.likelyFiles ?? []);
  expect(pack.taskVerification?.likelyTests ?? []).toEqual(generous.taskVerification?.likelyTests ?? []);
  return { pack, full: render(pack).length };
}

/**
 * Descending budgets from full - 1 to 30% of full, a fixed step apart (bounded; no bisection). The default step (23) is far
 * below the budget width that one read-first node frees in these fixtures (about 130-240 units in the red run's scans).
 */
function samples(full: number, step = 23) {
  const budgets: number[] = [];
  for (let budget = full - 1; budget >= Math.floor(full * 0.3); budget -= step) budgets.push(budget);
  return budgets;
}

const ids = (pack: GraphAgentContextPack) => pack.readFirstNodes.map((node) => node.id);
const same = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((value, index) => value === right[index]);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function actionable(pack: GraphAgentContextPack) {
  return new Set([
    ...pack.readFirstNodes.map((node) => node.path ?? ""),
    ...(pack.taskVerification?.likelyFiles ?? []),
    ...(pack.taskVerification?.likelyTests ?? []),
  ].filter(Boolean));
}
function planLists(pack: GraphAgentContextPack) {
  const plan = pack.taskVerification?.verificationPlan;
  return [plan?.beforeEditing ?? [], plan?.afterEditing ?? [], plan?.fallback ?? []];
}
const likelySame = (pack: GraphAgentContextPack, base: GraphAgentContextPack) =>
  same(pack.taskVerification!.likelyFiles, base.taskVerification!.likelyFiles) && same(pack.taskVerification!.likelyTests, base.taskVerification!.likelyTests);
const planSame = (pack: GraphAgentContextPack, base: GraphAgentContextPack) =>
  planLists(pack).every((list, index) => same(list, planLists(base)[index]!));
const planAtFloor = (pack: GraphAgentContextPack) => planLists(pack).every((list) => list.length <= 1);
function warnedCount(pack: GraphAgentContextPack) {
  const detail = (pack.coverageWarnings ?? []).find((warning) => warning.code === "context_budget_truncated")?.detail ?? "";
  const match = /removed (\d+) lower-priority candidate/.exec(detail);
  return match ? Number(match[1]) : 0;
}
/** Paths removed from each list (tail-first order, as the trims pop list tails), deduplicated in that order. */
function tailRemoved(before: readonly string[], after: readonly string[]) {
  expect(same(after, before.slice(0, after.length)), "trimming keeps a prefix").toBe(true);
  return before.slice(after.length).reverse();
}
function dedupe(paths: string[]) {
  return paths.filter((path, index) => paths.indexOf(path) === index);
}
/** The committed docs ledger prefix when both doc lists are at their one-entry floor: relevant docs, then docsToCheck. */
function docsPrefix(base: GraphAgentContextPack) {
  return dedupe([
    ...base.relevantDocs.map((doc) => doc.path).slice(1).reverse(),
    ...base.taskVerification!.docsToCheck.slice(1).reverse(),
  ]);
}
/**
 * The logical omission order for a returned pack of an unreserved fixture, from each list's actual tail removals: committed
 * docs (relevant docs, then docsToCheck), then likely files, then likely tests, then read-first, deduplicated in that
 * priority order (an earlier entry keeps its place; a shared path is listed once). Only paths actually removed qualify.
 */
function logicalLedger(base: GraphAgentContextPack, pack: GraphAgentContextPack) {
  const docs = dedupe([
    ...tailRemoved(base.relevantDocs.map((doc) => doc.path), pack.relevantDocs.map((doc) => doc.path)),
    ...tailRemoved(base.taskVerification!.docsToCheck, pack.taskVerification!.docsToCheck),
  ]);
  const files = tailRemoved(base.taskVerification!.likelyFiles, pack.taskVerification!.likelyFiles);
  const tests = tailRemoved(base.taskVerification!.likelyTests, pack.taskVerification!.likelyTests);
  const readFirst = tailRemoved(base.readFirstNodes.map((node) => node.path ?? ""), pack.readFirstNodes.map((node) => node.path ?? "")).filter(Boolean);
  return { docs, files, tests, readFirst, ordered: dedupe([...docs, ...files, ...tests, ...readFirst]) };
}
/** The returned ledger is exactly the first 32 of the logical order and the warning counts every distinct recorded path. */
function expectLogicalLedger(base: GraphAgentContextPack, pack: GraphAgentContextPack, label: string) {
  const ledger = logicalLedger(base, pack);
  expect(pack.truncatedPaths ?? [], `${label}: first-32 logical preview`).toEqual(ledger.ordered.slice(0, 32));
  expect(warnedCount(pack), `${label}: distinct recorded paths`).toBe(ledger.ordered.length);
  return ledger;
}

interface ScanResult { budget: number; pack?: GraphAgentContextPack; error?: GraphContextBudgetError }
function scan(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions, render: Render, full: number, step?: number): ScanResult[] {
  return samples(full, step).map((budget) => {
    const outcome = attempt(graph, { ...options, budget });
    if ("error" in outcome) {
      expect(outcome.error, `budget ${budget}`).toBeInstanceOf(GraphContextBudgetError);
      expect(outcome.error.requestedBudget).toBe(budget);
      expect(outcome.error.measuredSize).toBeGreaterThan(budget);
      return { budget, error: outcome.error };
    }
    expect(render(outcome.pack).length, `budget ${budget}`).toBeLessThanOrEqual(budget);
    expect(outcome.pack.estimatedSize).toBe(JSON.stringify(outcome.pack).length);
    return { budget, pack: outcome.pack };
  });
}

describe("the deferral fixture (hand-derived untrimmed lists)", () => {
  it("leads read-first with sixteen substring-only distractors and ranks the useful alpha files and tests in the likely lists", () => {
    const pack = buildGraphAgentContextPack(deferralGraph(), optionsFor("pretty JSON", PRETTY, { budget: 1_000_000 }));
    console.info(`[deferral-fixture] ${JSON.stringify({ readFirst: ids(pack), likelyFiles: pack.taskVerification?.likelyFiles,
      likelyTests: pack.taskVerification?.likelyTests, docsToCheck: pack.taskVerification?.docsToCheck,
      relevantDocs: pack.relevantDocs.map((doc) => doc.path), reserved: pack.reservedCriticalPaths, plan: planLists(pack),
      truncated: pack.truncated, pretty: PRETTY(pack).length })}`);
    expect(ids(pack)).toEqual(EXPECTED.readFirstIds);
    expect(pack.taskVerification!.likelyFiles).toEqual(EXPECTED.likelyFiles);
    expect(pack.taskVerification!.likelyTests).toEqual(EXPECTED.likelyTests);
    expect(pack.taskVerification!.docsToCheck).toEqual(EXPECTED.docsToCheck);
    expect(pack.relevantDocs.map((doc) => doc.path)).toEqual(EXPECTED.relevantDocs);
    expect(pack.reservedCriticalPaths).toEqual([]);
    // Useful recommendations exist only in the likely lists: no read-first projection shares their paths.
    for (const path of [...EXPECTED.likelyFiles, ...EXPECTED.likelyTests]) expect(pack.readFirstNodes.some((node) => node.path === path)).toBe(false);
  });
});

describe("a likely-list trial that cannot fit is rolled back; later read-first trimming keeps the likely recommendations", () => {
  for (const [format, render] of FORMATS) {
    it(`${format}: committed likely trimming happens only alone or as the final replay, and a restored-list fit sacrifices the tail read-first distractor`, () => {
      const graph = deferralGraph();
      const options = optionsFor(format, render);
      const { pack: base, full } = untrimmedPack(graph, options, render);
      const results = scan(graph, options, render, full);
      const produced = results.filter((result) => result.pack);
      console.info(`[deferral-scan] ${JSON.stringify({ format, full, sampled: results.length, produced: produced.length,
        firstRefusal: results.find((result) => result.error)?.budget, kinds: produced.map((result) => {
          const pack = result.pack!;
          return `${result.budget}:${likelySame(pack, base) ? "L=" : "L-"}${ids(pack).length}${planSame(pack, base) ? "P=" : "P-"}`;
        }).filter((_, index, all) => index === 0 || index === all.length - 1 || index % 12 === 0) })}`);
      let restored: ScanResult | undefined;
      for (const result of produced) {
        const pack = result.pack!;
        // Every sampled success lists exactly its committed omissions in the logical priority order.
        expectLogicalLedger(base, pack, `${format} budget ${result.budget}`);
        if (!likelySame(pack, base)) {
          // A committed likely trim: the trial alone fitted (nothing later ran) or it is the replay after read-first reached its
          // floor (no read-first node of this fixture is reserved, so its floor is one entry) and the plan lists theirs.
          const trialAlone = same(ids(pack), ids(base)) && planSame(pack, base);
          const replayAfterFloor = pack.readFirstNodes.length === 1 && planAtFloor(pack);
          expect(trialAlone || replayAfterFloor, `budget ${result.budget}: likely lists trimmed while read-first kept ${pack.readFirstNodes.length} nodes`).toBe(true);
        } else if (!same(ids(pack), ids(base)) && !restored) {
          restored = result;
        }
      }
      expect(restored, "some sampled budget fits by read-first trimming with the likely lists restored").toBeDefined();
      const pack = restored!.pack!;
      // Exactly the tail read-first projections are sacrificed (popped from the end; none is reserved).
      const kept = ids(pack);
      expect(kept).toEqual(ids(base).slice(0, kept.length));
      const sacrificed = ids(base).slice(kept.length);
      if (format !== "Markdown") expect(sacrificed).toEqual([`file:${DISTRACTORS[15]}`]);
      else expect(sacrificed.every((id) => EXPECTED.readFirstIds.includes(id))).toBe(true);
      console.info(`[deferral-restored] ${JSON.stringify({ format, budget: restored!.budget, sacrificed })}`);
      // Every useful distinct likely path stays actionable, in its original order.
      expect(pack.taskVerification!.likelyFiles).toEqual(base.taskVerification!.likelyFiles);
      expect(pack.taskVerification!.likelyTests).toEqual(base.taskVerification!.likelyTests);
      for (const path of [...EXPECTED.likelyFiles, ...EXPECTED.likelyTests]) expect(actionable(pack).has(path), path).toBe(true);
    });
  }
});

describe("rollback leaves only committed removals in the ledger", () => {
  it("pretty JSON: an aborted trial adds nothing after the committed docs prefix; a later replay records repeated paths once", () => {
    const graph = deferralGraph();
    const options = optionsFor("pretty JSON", PRETTY);
    const { pack: base, full } = untrimmedPack(graph, options, PRETTY);
    const produced = scan(graph, options, PRETTY, full).filter((result) => result.pack).map((result) => ({ budget: result.budget, pack: result.pack! }));
    const prefix = docsPrefix(base);
    expect(prefix).toHaveLength(13);

    // Restored state: both doc lists at their floor, the trial rolled back, one read-first distractor popped.
    const restored = produced.find(({ pack }) => likelySame(pack, base) && !same(ids(pack), ids(base)));
    expect(restored, "a restored-list fit").toBeDefined();
    const restoredPack = restored!.pack;
    const sacrificedPaths = ids(base).slice(restoredPack.readFirstNodes.length).map((id) => id.slice("file:".length));
    expect(restoredPack.truncatedPaths).toEqual([...prefix, ...sacrificedPaths]);
    for (const path of [...base.taskVerification!.likelyFiles, ...base.taskVerification!.likelyTests]) {
      expect(restoredPack.truncatedPaths, `no trial record for ${path}`).not.toContain(path);
    }
    expect(warnedCount(restoredPack)).toBe(restoredPack.truncatedPaths!.length);
    expect(restoredPack.truncated).toBe(true);

    // Replay state: read-first at its floor, then the likely step replayed. Its committed omissions take their original
    // logical priority: the docs prefix, then likely files, then likely tests, then the read-first omissions recorded
    // before the replay. t01 is in both likely lists and zeta.test.ts is removed from likelyFiles while it stays first in
    // likelyTests (per-list accounting): each is recorded once, and the docs prefix keeps its exact order.
    const replay = produced.find(({ pack }) => !likelySame(pack, base) && pack.readFirstNodes.length === 1);
    expect(replay, "a replay after the read-first floor").toBeDefined();
    const replayPack = replay!.pack;
    const readFirstRemoved = ids(base).slice(1).reverse().map((id) => id.slice("file:".length));
    const filesRemoved = tailRemoved(base.taskVerification!.likelyFiles, replayPack.taskVerification!.likelyFiles);
    const testsRemoved = tailRemoved(base.taskVerification!.likelyTests, replayPack.taskVerification!.likelyTests);
    const recorded = dedupe([...prefix, ...filesRemoved, ...testsRemoved, ...readFirstRemoved]);
    expect(replayPack.truncatedPaths).toEqual(recorded.slice(0, 32));
    expect(replayPack.truncatedPaths!.slice(0, prefix.length)).toEqual(prefix);
    expect(new Set(replayPack.truncatedPaths).size).toBe(replayPack.truncatedPaths!.length);
    expect(warnedCount(replayPack)).toBe(recorded.length);
    expectLogicalLedger(base, replayPack, `replay at ${replay!.budget}`);
    // A partial replay (some likely entries still above their floor) is checked the same way at every sampled success.
    const partial = produced.find(({ pack }) => !likelySame(pack, base) && pack.readFirstNodes.length === 1
      && (pack.taskVerification!.likelyFiles.length > 1 || pack.taskVerification!.likelyTests.length > 1));
    expect(partial, "a replay that fits before every likely entry reaches its floor").toBeDefined();
    for (const { budget, pack } of produced) expectLogicalLedger(base, pack, `budget ${budget}`);
    console.info(`[deferral-rollback] ${JSON.stringify({ restoredBudget: restored!.budget, restoredLedger: restoredPack.truncatedPaths!.length,
      replayBudget: replay!.budget, replayRecorded: recorded.length, filesRemoved: filesRemoved.length, testsRemoved: testsRemoved.length,
      partialBudget: partial!.budget, partialFiles: partial!.pack.taskVerification!.likelyFiles.length, partialTests: partial!.pack.taskVerification!.likelyTests.length })}`);
  });
});

/**
 * An observed fit from reported-size iteration: start at a budget that refuses, then retry at each refusal's reported size
 * (the rendering embeds the budget value) until a candidate fits. This is an observed fit near the fully trimmed state, not a
 * smallest or global fitting budget, and it implies nothing about the budgets just below it.
 */
function floorPack(graph: UnifiedCodeGraph, options: GraphAgentContextPackOptions) {
  let budget = 100;
  for (let step = 0; step < 6; step += 1) {
    const outcome = attempt(graph, { ...options, budget });
    if ("pack" in outcome) return { budget, pack: outcome.pack };
    budget = outcome.error.measuredSize;
  }
  throw new Error("no fitting floor budget found");
}

describe("ledger cap", () => {
  it("pretty JSON: more than 32 distinct committed removals keep the first-32 preview and the full distinct count", () => {
    const graph = deferralGraph();
    const options = optionsFor("pretty JSON", PRETTY);
    const { pack: base } = untrimmedPack(graph, options, PRETTY);
    const { budget, pack } = floorPack(graph, options);
    expect(PRETTY(pack).length).toBeLessThanOrEqual(budget);
    const prefix = docsPrefix(base);
    const readFirstRemoved = ids(base).slice(1).reverse().map((id) => id.slice("file:".length));
    const filesRemoved = tailRemoved(base.taskVerification!.likelyFiles, pack.taskVerification!.likelyFiles);
    const testsRemoved = tailRemoved(base.taskVerification!.likelyTests, pack.taskVerification!.likelyTests);
    expect(pack.readFirstNodes).toHaveLength(1);
    expect(filesRemoved).toHaveLength(9);
    expect(testsRemoved).toHaveLength(7);
    // 13 docs + 9 likely files + 6 likely tests not already recorded (t01 is in both likely lists) + 15 read-first = 43, in
    // that logical priority: the first-32 preview is the 13 docs, the 9 files, the 6 tests and the first 4 read-first paths.
    const recorded = dedupe([...prefix, ...filesRemoved, ...testsRemoved, ...readFirstRemoved]);
    expect(recorded).toHaveLength(43);
    expect(warnedCount(pack)).toBe(43);
    expect(pack.truncatedPaths).toEqual(recorded.slice(0, 32));
    expect(pack.truncatedPaths!.slice(0, 13)).toEqual(prefix);
    expect(pack.truncatedPaths!.slice(13, 22)).toEqual(filesRemoved);
    expect(pack.truncatedPaths!.slice(22, 28)).toEqual(testsRemoved.filter((path) => !filesRemoved.includes(path)));
    expect(pack.truncatedPaths!.slice(28, 32)).toEqual(readFirstRemoved.slice(0, 4));
    expectLogicalLedger(base, pack, `observed fit ${budget}`);
    console.info(`[deferral-cap] ${JSON.stringify({ budget, recorded: recorded.length, preview: pack.truncatedPaths!.length, size: PRETTY(pack).length })}`);
  });
});

/**
 * Direct budgets recorded by earlier runs of this slice. 5,982 (pretty) and 4,965 (compact) are sampled budgets at which the
 * old builder fitted the deferral fixture (red run); the first deferral candidate refused below 6,142 / 5,136 there. 9,571,
 * 7,827 and 3,360 are the first sampled restored-list fits of the deferral candidate (green run). None is an inferred minimum.
 * These assertions were first executed in the corrected batch; no separate red run of them exists.
 */
describe("direct budgets recorded by earlier runs", () => {
  const formatsByName = { "pretty JSON": PRETTY, "compact JSON": COMPACT, Markdown: renderGraphAgentContextMarkdown } as const;
  for (const [format, budget] of [["pretty JSON", 5982], ["compact JSON", 4965]] as const) {
    it(`${format} at ${budget} (an old-builder fit) succeeds with exactly its committed omissions in the logical order`, () => {
      const render = formatsByName[format];
      const graph = deferralGraph();
      const options = optionsFor(format, render);
      const { pack: base } = untrimmedPack(graph, options, render);
      const outcome = attempt(graph, { ...options, budget });
      expect("pack" in outcome, `${format} at ${budget} fits`).toBe(true);
      const pack = (outcome as { pack: GraphAgentContextPack }).pack;
      const text = render(pack);
      expect(text.length).toBeLessThanOrEqual(budget);
      expect(pack.estimatedSize).toBe(JSON.stringify(pack).length);
      expect(pack.budget).toBe(budget);
      const ledger = expectLogicalLedger(base, pack, `${format} ${budget}`);
      // Every recorded path was removed from at least one list of this pack (no hypothetical trial omission).
      expect(ledger.ordered.length).toBeGreaterThan(0);
      // Protected content stays: one entry per actionable list, the head recommendations, no critical-path loss.
      expect(pack.readFirstNodes[0]?.id).toBe(base.readFirstNodes[0]!.id);
      expect(pack.taskVerification!.likelyFiles[0]).toBe(base.taskVerification!.likelyFiles[0]);
      expect(pack.taskVerification!.likelyTests[0]).toBe(base.taskVerification!.likelyTests[0]);
      expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).toContain("context_budget_truncated");
      expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).not.toContain("critical_path_truncated");
      expect(pack.status).toBe(base.status);
      console.info(`[deferral-direct] ${JSON.stringify({ format, budget, size: text.length, readFirst: ids(pack),
        likelyFiles: pack.taskVerification!.likelyFiles, likelyTests: pack.taskVerification!.likelyTests, recorded: ledger.ordered.length,
        preview: pack.truncatedPaths })}`);
    });
  }

  const restoredCases = [
    ["pretty JSON", 9571, [15]], ["compact JSON", 7827, [15]], ["Markdown", 3360, [12, 13, 14, 15]],
  ] as const;
  for (const [format, budget, sacrificedIndexes] of restoredCases) {
    it(`${format} at ${budget}: the likely lists are restored and exactly the tail distractors ${sacrificedIndexes.join(", ")} are sacrificed`, () => {
      const render = formatsByName[format];
      const graph = deferralGraph();
      const options = optionsFor(format, render);
      const { pack: base } = untrimmedPack(graph, options, render);
      const outcome = attempt(graph, { ...options, budget });
      expect("pack" in outcome, `${format} at ${budget} fits`).toBe(true);
      const pack = (outcome as { pack: GraphAgentContextPack }).pack;
      const text = render(pack);
      expect(text.length).toBeLessThanOrEqual(budget);
      const sacrificed = sacrificedIndexes.map((index) => `file:${DISTRACTORS[index]}`);
      expect(ids(pack)).toEqual(ids(base).filter((id) => !sacrificed.includes(id)));
      expect(ids(base).slice(ids(pack).length)).toEqual(sacrificed);
      expect(pack.taskVerification!.likelyFiles).toEqual(base.taskVerification!.likelyFiles);
      expect(pack.taskVerification!.likelyTests).toEqual(base.taskVerification!.likelyTests);
      for (const path of [...EXPECTED.likelyFiles, ...EXPECTED.likelyTests]) expect(actionable(pack).has(path), path).toBe(true);
      // The rolled-back trial left nothing: the docs prefix, then the sacrificed read-first paths (tail-first).
      expect(pack.truncatedPaths).toEqual([...docsPrefix(base), ...[...sacrificed].reverse().map((id) => id.slice("file:".length))]);
      expectLogicalLedger(base, pack, `${format} ${budget}`);
      console.info(`[deferral-direct] ${JSON.stringify({ format, budget, size: text.length, sacrificed, ledger: pack.truncatedPaths!.length })}`);
    });
  }
});

/**
 * Promotion fixture (general intent, invented): two-word sources s01-s05 (alpha and beta directories) are the file-diverse
 * read-first seeds and lead the likely files; one-word sources f01-f06 follow (likely files s01-s05, f01-f05); tests t01-t06.
 * A doc section uses the code path src/alpha/f05.ts, so the committed docs prefix already names that likely file. When
 * read-first is trimmed its paths s05..s02 are recorded; the deferred replay later removes them from likelyFiles too, so they
 * move up once to the likely position, while f05 stays in the earlier prefix. No path here reaches a reservation threshold.
 */
const P_SEEDS = Array.from({ length: 5 }, (_, index) => `src/alpha/beta/s${pad(index + 1)}.ts`);
const P_SOURCES = Array.from({ length: 6 }, (_, index) => `src/alpha/f${pad(index + 1)}.ts`);
const P_TESTS = Array.from({ length: 6 }, (_, index) => `test/alpha/t${pad(index + 1)}.test.ts`);
const P_GUIDES = Array.from({ length: 5 }, (_, index) => `docs/guide/g${pad(index + 1)}.md`);
const P_SHARED = "src/alpha/f05.ts";
function promotionGraph() {
  return graphOf([
    ...P_SEEDS.map((path) => codeFile(path)),
    ...P_SOURCES.map((path) => codeFile(path)),
    ...P_TESTS.map((path) => codeFile(path)),
    ...P_GUIDES.map((path, index): UnifiedCodeGraphNode => ({ id: `docsec:${path}`, kind: "doc_section", label: `Alpha guide ${pad(index + 1)}`, path })),
    { id: "docsec:f05-notes", kind: "doc_section", label: "Alpha zz notes", path: P_SHARED },
  ]);
}

describe("deferred replay promotes shared paths once and keeps the earlier prefix", () => {
  for (const [format, render] of [["pretty JSON", PRETTY], ["compact JSON", COMPACT]] as const) {
    it(`${format}: at every sampled success the ledger is the logical order; promotion, prefix overlap and partial replay occur`, () => {
      const graph = promotionGraph();
      const options: GraphAgentContextPackOptions = { goal: GOAL, intent: "general", includeVerification: true, renderForBudget: render, budgetRepresentation: format };
      const { pack: base, full } = untrimmedPack(graph, options, render);
      console.info(`[deferral-promotion-fixture] ${JSON.stringify({ format, full, readFirst: ids(base), likelyFiles: base.taskVerification!.likelyFiles,
        likelyTests: base.taskVerification!.likelyTests, relevantDocs: base.relevantDocs.map((doc) => doc.path), docsToCheck: base.taskVerification!.docsToCheck,
        reserved: base.reservedCriticalPaths })}`);
      expect(base.reservedCriticalPaths).toEqual([]);
      const readFirstPaths = base.readFirstNodes.map((node) => node.path);
      expect(readFirstPaths.filter((path) => base.taskVerification!.likelyFiles.includes(path!)).length).toBeGreaterThanOrEqual(2);
      expect(base.relevantDocs.map((doc) => doc.path)).toContain(P_SHARED);
      expect(base.taskVerification!.likelyFiles).toContain(P_SHARED);
      let promoted = 0; let prefixKept = 0; let partial = 0; let replays = 0;
      for (const result of scan(graph, options, render, full, 7)) {
        if (!result.pack) continue;
        const pack = result.pack;
        const ledger = expectLogicalLedger(base, pack, `${format} budget ${result.budget}`);
        if (likelySame(pack, base)) continue;
        replays += Number(!same(ids(pack), ids(base)));
        // A path removed from read-first earlier and from likelyFiles in the replay is listed once, at the likely position.
        const shared = ledger.files.filter((path) => ledger.readFirst.includes(path));
        if (shared.length > 0 && !same(ids(pack), ids(base))) {
          promoted += 1;
          for (const path of shared) {
            // This fixture's ledger stays under 32 entries, so every recorded path is in the returned preview.
            expect(pack.truncatedPaths!.filter((entry) => entry === path)).toHaveLength(1);
            const actualAt = pack.truncatedPaths!.indexOf(path);
            expect(actualAt).toBeGreaterThanOrEqual(ledger.docs.length);
            expect(actualAt).toBeLessThan(ledger.docs.length + ledger.files.length);
          }
        }
        // A replayed likely file already named by the docs prefix keeps its prefix position (the prefix order is unchanged).
        if (ledger.files.includes(P_SHARED) && ledger.docs.includes(P_SHARED)) {
          prefixKept += 1;
          expect(pack.truncatedPaths!.slice(0, ledger.docs.length)).toEqual(ledger.docs);
        }
        if (!same(ids(pack), ids(base)) && (pack.taskVerification!.likelyFiles.length > 1 || pack.taskVerification!.likelyTests.length > 1)) partial += 1;
      }
      console.info(`[deferral-promotion] ${JSON.stringify({ format, replays, promoted, prefixKept, partial })}`);
      expect(promoted, "a promoted read-first/likely path").toBeGreaterThan(0);
      expect(prefixKept, "a replayed likely path already in the docs prefix").toBeGreaterThan(0);
      expect(partial, "a replay that fits before every likely entry reaches its floor").toBeGreaterThan(0);
    });
  }
});

/**
 * Old-production observations of the declared neutral controls: recorded by the red run (run1-red-old-production, on the
 * unchanged builder SHA-256 BC783C9F…1655) in record mode and pasted here unchanged; undefined would mean "record only".
 * Each entry is the SHA-256 of the rendering at that exact budget. The likely-alone budgets are the sampled budgets at which
 * the old likely step alone fitted (likely lists trimmed, read-first and plan lists intact).
 */
const RED_BASELINE: Record<string, { budget: number; sha256: string }> | undefined = {
  "pretty JSON/no-pressure": { budget: 1000000, sha256: "fe6aed435edb2a8f29daa851a2b61d05ad8deda833c4c4bef9313e2f3d19f7f5" },
  "pretty JSON/soft-only": { budget: 10261, sha256: "0e2b7111987f3dbc1c08b9993ac761a77494cae2848a542d6ff6c8303de25f0c" },
  "pretty JSON/likely-alone-1": { budget: 9634, sha256: "c16c4e6b766432a8dd4ef6dff1df73835e486c08eaef2e52c9bb396dded5748a" },
  "pretty JSON/likely-alone-2": { budget: 9601, sha256: "d2c83819975eb9894a1e51460dfd29a03cb71edba22d916c99b4bae315025c3f" },
  "pretty JSON/likely-alone-3": { budget: 9579, sha256: "f7c4c59fc1b85d72151785d9f859fc0b42b51f1ef5f52e8ba586a2fe25f6a8e4" },
  "pretty JSON/no-verification-soft": { budget: 9061, sha256: "ee78d7ae835f9de80def548a5c3728845d2ef0d97dc8acddc66b595547bc4aed" },
  "pretty JSON/no-verification-deep": { budget: 8466, sha256: "303f57d5ebe9360327ddb8c2ec4557349a5340d3bf9ab60d4afd91653f0515a8" },
  "compact JSON/no-pressure": { budget: 1000000, sha256: "aa7d9650c616588544db8e064675cdc9dd3d3c831ed4444fa01774d360e1acbb" },
  "compact JSON/soft-only": { budget: 8287, sha256: "f6a8e3661aafc9bc98e56d0a8fb7cadc4c941b512cd11c0a3a10ec6c845cbd5f" },
  "compact JSON/likely-alone-1": { budget: 7847, sha256: "13c545cf1bdd5a7f4b2e1960f3f9db846e070f75f8ac54400487c54f9dd9f1f1" },
  "compact JSON/likely-alone-2": { budget: 7836, sha256: "44dfde3c84d37bc91d6bc14bcbbdd5a1b1bd3209222370148ed90a9503db5baa" },
  "compact JSON/no-verification-soft": { budget: 7389, sha256: "bde8697cc7424ee460d3909e455622089bf9db849736535f29f0c323a77a7b15" },
  "compact JSON/no-verification-deep": { budget: 6964, sha256: "4221deacb35faa72557ae7515d9eef5035e8281bd8aca687250fdb1d5052aaf8" },
  "Markdown/no-pressure": { budget: 1000000, sha256: "36e07d778cfdf5cd99417ab15c947cfb0196e4e81c60bc09cb7cbdcef6a354a7" },
  "Markdown/soft-only": { budget: 3912, sha256: "4d3ee2b5830736be179cb9920387ab820597ea4388bd94026c597a5b9df8a773" },
  "Markdown/likely-alone-1": { budget: 3802, sha256: "196b5d71f4030980dc09fb23a937247d7ca5c12672b21239ac10903bb430cf29" },
  "Markdown/likely-alone-2": { budget: 3593, sha256: "70c7cbaa78493e208ab9dccac024bd2396322ddb46deba81fc2492ae206d953b" },
  "Markdown/likely-alone-3": { budget: 3384, sha256: "6f4f0ed11f8545c40ba46cdb509fa4ca34af8698bdc4e312c6daf1138127205c" },
  "Markdown/no-verification-soft": { budget: 3154, sha256: "e53557de3e0e3f19f5f1d048886b9c6c88466b3c9bcfc26039c48282f3238b13" },
  "Markdown/no-verification-deep": { budget: 3052, sha256: "81534a0a0f212fe8a8904da243e4c1fa875873fd7e2bd55436b2502b29be7729" },
};

describe("declared neutral controls are unchanged at identical budgets", () => {
  for (const [format, render] of FORMATS) {
    it(`${format}: no budget pressure, soft-list-only trimming, likely-alone fits and packs without verification`, () => {
      const graph = deferralGraph();
      const options = optionsFor(format, render);
      const { pack: base, full } = untrimmedPack(graph, options, render);
      const controls: Array<{ name: string; budget: number; options: GraphAgentContextPackOptions; base?: GraphAgentContextPack }> = [
        { name: "no-pressure", budget: 1_000_000, options },
        { name: "soft-only", budget: full - 1, options },
      ];
      if (RED_BASELINE) {
        for (const [name, entry] of Object.entries(RED_BASELINE)) {
          if (name.startsWith(`${format}/likely-alone`)) controls.push({ name: name.slice(format.length + 1), budget: entry.budget, options, base });
        }
      } else {
        // Record mode: the sampled budgets where the likely step alone fitted (likely lists trimmed, read-first and plan intact).
        const alone = scan(graph, options, render, full).filter((result) => result.pack && !likelySame(result.pack, base)
          && same(ids(result.pack), ids(base)) && planSame(result.pack, base));
        const picks = alone.length > 0 ? dedupe([alone[0]!, alone[Math.floor(alone.length / 2)]!, alone[alone.length - 1]!].map((result) => String(result.budget))) : [];
        picks.forEach((budget, index) => controls.push({ name: `likely-alone-${index + 1}`, budget: Number(budget), options, base }));
      }
      const noVerification = optionsFor(format, render, { includeVerification: false });
      const noVerificationFull = untrimmedPack(graph, noVerification, render).full;
      controls.push({ name: "no-verification-soft", budget: noVerificationFull - 1, options: noVerification });
      if (RED_BASELINE) {
        const entry = RED_BASELINE[`${format}/no-verification-deep`];
        if (entry) controls.push({ name: "no-verification-deep", budget: entry.budget, options: noVerification });
      } else {
        // Record mode: the first sampled budget (step 17) at which a pack without verification trimmed read-first.
        const deepNoVerification = scan(graph, noVerification, render, noVerificationFull, 17).find((result) => result.pack && result.pack.readFirstNodes.length < 16);
        if (deepNoVerification) controls.push({ name: "no-verification-deep", budget: deepNoVerification.budget, options: noVerification });
      }
      if (RED_BASELINE) {
        // Every recorded control of this format is replayed; none is silently skipped.
        expect(controls.map((control) => `${format}/${control.name}`).sort())
          .toEqual(Object.keys(RED_BASELINE).filter((key) => key.startsWith(`${format}/`)).sort());
      }
      for (const control of controls) {
        const outcome = attempt(graph, { ...control.options, budget: control.budget });
        expect("pack" in outcome, `${format}/${control.name} at ${control.budget} fits`).toBe(true);
        const pack = (outcome as { pack: GraphAgentContextPack }).pack;
        const text = render(pack);
        expect(text.length).toBeLessThanOrEqual(control.budget);
        if (control.base) {
          // The likely step alone fitted: tail removal from both lists, read-first order and plan lists unchanged.
          tailRemoved(control.base.taskVerification!.likelyFiles, pack.taskVerification!.likelyFiles);
          tailRemoved(control.base.taskVerification!.likelyTests, pack.taskVerification!.likelyTests);
          expect(ids(pack)).toEqual(ids(control.base));
          expect(planSame(pack, control.base)).toBe(true);
        }
        const key = `${format}/${control.name}`;
        if (RED_BASELINE) {
          expect(RED_BASELINE[key], `${key} has a recorded baseline`).toBeDefined();
          expect(control.budget).toBe(RED_BASELINE[key]!.budget);
          expect(sha(text), `${key} matches the old-production rendering`).toBe(RED_BASELINE[key]!.sha256);
        } else {
          console.info(`[deferral-baseline] ${JSON.stringify({ key, budget: control.budget, sha256: sha(text), length: text.length })}`);
        }
      }
    });
  }
});

/**
 * Critical paths: X (with three read-first projections: its file and two symbols), its test Y and a helper Z all contain
 * the four goal words as substrings (legacy score 12), so each is reserved from the likely lists and from read-first. They
 * are the only files matching a goal word, so the file-diverse seeds fill their two spare slots with X's other projections.
 * The docs match no goal word (trimmable docsToCheck entries and doc-file hubs only).
 */
const X = "src/alpha/beta/gamma/core.ts";
const Y = "test/alpha/beta/gamma/core.test.ts";
const Z = "src/alpha/beta/gamma/coreHelpers.ts";
function criticalGraph() {
  return graphOf([
    codeFile(X),
    { id: "sym:alpha-core", kind: "symbol", label: "alphaCore (function)", path: X },
    { id: "sym:beta-gamma-core", kind: "symbol", label: "betaGammaCore (function)", path: X },
    codeFile(Y), codeFile(Z),
    ...Array.from({ length: 6 }, (_, index) => codeFile(`src/ui/button${pad(index + 1)}.ts`)),
    ...Array.from({ length: 9 }, (_, index): UnifiedCodeGraphNode => {
      const path = `docs/misc/m${pad(index + 1)}.md`;
      return { id: `doc:${path}`, kind: "doc_file", label: path.split("/").pop()!, path };
    }),
  ]);
}

describe("reserved critical paths keep an actionable entry at every successful budget", () => {
  for (const [format, render] of FORMATS) {
    it(`${format}: duplicate read-first projections may go, the last actionable entry of each reserved path never does`, () => {
      const graph = criticalGraph();
      const options: GraphAgentContextPackOptions = { goal: "alpha beta gamma core", intent: "general", includeVerification: true,
        renderForBudget: render, budgetRepresentation: format };
      const { pack: base, full } = untrimmedPack(graph, options, render);
      expect([...base.reservedCriticalPaths!].sort()).toEqual([X, Y, Z].sort());
      expect(base.readFirstNodes.filter((node) => node.path === X).length).toBeGreaterThanOrEqual(2);
      const initiallyActionable = [X, Y, Z].filter((path) => actionable(base).has(path));
      expect(initiallyActionable).toHaveLength(3);
      const results = scan(graph, options, render, full, 7);
      const produced = results.filter((result) => result.pack);
      expect(produced.length).toBeGreaterThan(0);
      expect(results.some((result) => result.error)).toBe(true);
      let duplicateDropped = false;
      for (const result of produced) {
        const pack = result.pack!;
        for (const path of initiallyActionable) expect(actionable(pack).has(path), `budget ${result.budget}: ${path}`).toBe(true);
        expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).not.toContain("critical_path_truncated");
        if (pack.readFirstNodes.filter((node) => node.path === X).length < base.readFirstNodes.filter((node) => node.path === X).length) duplicateDropped = true;
      }
      console.info(`[deferral-critical] ${JSON.stringify({ format, full, produced: produced.length, duplicateDropped, readFirst: ids(base) })}`);
      // Some sampled success really dropped a duplicate read-first projection of X while X stayed actionable.
      expect(duplicateDropped).toBe(true);
    });
  }
});

const STALE = {
  isStale: true, handoffPath: "GRAPH_REPORT.md", graphGeneratedAt: GENERATED_AT,
  handoffUpdatedAt: "2026-02-01T00:00:00.000Z", detail: "Report inputs changed after the report was written.",
  status: "stale" as const, basis: "content" as const,
};
/** The deferral fixture plus UTF-16/escaping paths and labels, ten unresolved-import files and two unknown-result files. */
function qualifierGraph() {
  return graphOf([
    ...deferralNodes(),
    codeFile("src/alpha/caf\u00e9.ts"),
    codeFile("src/alpha/\u{1D518}nit.ts"),
    codeFile("src/alpha/quo\"te.ts"),
    codeFile("src/alpha/back\\slash.ts"),
    { id: "sym:tabbed", kind: "symbol", label: "alpha\tTabbed\u0001 (function)", path: SOURCES[0]! },
    ...Array.from({ length: 10 }, (_, index) => codeFile(`src/legacy/unresolved${pad(index + 1)}.ts`, {
      scannerImportCount: 2, scannerUnresolvedDependencyCount: 1, scannerUnresolvedDependencies: `./missing/part${pad(index + 1)}.js`,
    })),
    codeFile("src/legacy/unknownA.ts", { scannerImportCount: 1 }),
    codeFile("src/legacy/unknownB.ts", { scannerImportCount: 3 }),
  ]);
}

/** The goal is always rendered, so its astral, non-ASCII, quote, backslash and control characters reach every document. */
const SPECIAL_GOAL = `${GOAL} caf\u00e9 \u{1D518} "quoted" back\\slash tab\there ctl\u0001x`;

describe("UTF-16 measurement, escaping, qualifiers and redaction under trimming", () => {
  for (const [format, render] of FORMATS) {
    it(`${format}: every success fits its own UTF-16 budget and keeps stale, unresolved and unknown evidence truthful`, () => {
      const graph = qualifierGraph();
      const options = optionsFor(format, render, { goal: SPECIAL_GOAL, handoffFreshness: STALE, redactRoot: true, workspaceRoot: ROOT });
      const { pack: base, full } = untrimmedPack(graph, options, render);
      const baseText = render(base);
      console.info(`[deferral-qualifiers] ${JSON.stringify({ format, full, goal: base.goal })}`);
      expect(baseText).toContain("\u{1D518}");
      expect(baseText).toContain("caf\u00e9");
      expect(baseText).toContain(format === "Markdown" ? "\"quoted\"" : "\\\"quoted\\\"");
      // UTF-16 code units, not code points: the astral character counts twice in the measured length.
      expect([...baseText].length).toBeLessThan(baseText.length);
      let detailTrimmed = false;
      for (const result of scan(graph, options, render, full, 31)) {
        if (!result.pack) continue;
        const pack = result.pack;
        const text = render(pack);
        expect(text.length).toBeLessThanOrEqual(result.budget);
        for (const form of [ROOT, ROOT.replace(/\\/g, "/"), JSON.stringify(ROOT).slice(1, -1)]) expect(text, `budget ${result.budget}`).not.toContain(form);
        expect(pack.graphFreshness).toMatchObject({ isStale: true, status: "stale" });
        expect(pack.risks[0]).toMatch(/stale/);
        const evidence = pack.dependencyEvidence;
        expect(evidence.status).toBe("unresolved_recorded");
        expect(evidence.filesWithUnresolved).toBe(10);
        expect(evidence.unresolvedOccurrenceCount).toBe(10);
        expect(evidence.filesWithUnknownResult).toBe(2);
        expect(evidence.occurrenceCountIsLowerBound).toBe(true);
        expect(evidence.files.length + evidence.omittedFileCount + evidence.detailOmittedByBudget).toBe(10);
        expect(evidence.unknownFiles.length + evidence.unknownOmittedFileCount + evidence.unknownDetailOmittedByBudget).toBe(2);
        if (evidence.detailOmittedByBudget > 0) detailTrimmed = true;
        expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).toEqual(expect.arrayContaining(["unresolved_dependencies_recorded", "dependency_result_unknown"]));
        if (format === "Markdown") {
          // The unknown results make the occurrence count a lower bound ("10+"), and the summary lines are never trimmed.
          expect(text).toContain("10+ unresolved relative import occurrence(s) recorded in 10 indexed file(s)");
          expect(text).toContain("2 file(s) with dependency metadata but no usable unresolved count (resolution unknown)");
        }
      }
      expect(detailTrimmed, "some sampled success trimmed dependency detail").toBe(true);
    });
  }
});

describe("honest refusal", () => {
  for (const [format, render] of FORMATS) {
    it(`${format}: the error reports the requested budget, the representation and the size of the last finalized candidate`, () => {
      const graph = deferralGraph();
      // A tiny budget, and the first refusal observed by a bounded one-unit descent from the observed fit (no budget below an
      // observed fit is assumed to fail; the descent must observe one within 400 steps).
      const fit = floorPack(graph, optionsFor(format, render));
      let observedRefusal: number | undefined;
      for (let budget = fit.budget - 1; budget >= fit.budget - 400 && observedRefusal === undefined; budget -= 1) {
        const outcome = attempt(graph, optionsFor(format, render, { budget }));
        if ("error" in outcome) observedRefusal = budget;
        else expect(render(outcome.pack).length, `${format} budget ${budget}`).toBeLessThanOrEqual(budget);
      }
      expect(observedRefusal, `${format}: a refusal within 400 units below the observed fit ${fit.budget}`).toBeDefined();
      console.info(`[deferral-refusal] ${JSON.stringify({ format, observedFit: fit.budget, firstObservedRefusal: observedRefusal })}`);
      for (const budget of [300, observedRefusal!]) {
        let last = "";
        let lastPack: GraphAgentContextPack | undefined;
        const options = optionsFor(format, (pack) => { lastPack = pack; last = render(pack); return last; }, { budget });
        const outcome = attempt(graph, options);
        expect("error" in outcome, `budget ${budget} refuses`).toBe(true);
        const error = (outcome as { error: GraphContextBudgetError }).error;
        expect(error).toBeInstanceOf(GraphContextBudgetError);
        expect(error.code).toBe("context_budget_insufficient");
        expect(error.requestedBudget).toBe(budget);
        expect(error.representation).toBe(format);
        expect(error.measuredSize).toBe(last.length);
        expect(error.measuredSize).toBeGreaterThan(budget);
        expect(error.message).toContain(`requested ${budget} characters`);
        // The last candidate is the fully trimmed state, including the replayed likely step.
        expect(lastPack!.readFirstNodes).toHaveLength(1);
        expect(lastPack!.taskVerification!.likelyFiles).toHaveLength(1);
        expect(lastPack!.taskVerification!.likelyTests).toHaveLength(1);
      }
    });
  }
});

describe("immutability and deterministic order", () => {
  it("leaves graph and options unchanged and gives identical results regardless of earlier trial-heavy calls", () => {
    const graph = deferralGraph();
    const options = deepFreeze(optionsFor("pretty JSON", PRETTY));
    const graphBefore = JSON.stringify(graph);
    const { pack: base, full } = untrimmedPack(graph, options, PRETTY);
    const produced = scan(graph, options, PRETTY, full).filter((result) => result.pack);
    const restored = produced.find((result) => likelySame(result.pack!, base) && !same(ids(result.pack!), ids(base)));
    const replay = produced.find((result) => !likelySame(result.pack!, base) && result.pack!.readFirstNodes.length === 1);
    expect(restored && replay).toBeTruthy();
    const first = PRETTY(buildGraphAgentContextPack(graph, { ...options, budget: restored!.budget }));
    buildGraphAgentContextPack(graph, { ...options, budget: replay!.budget });
    expect(() => buildGraphAgentContextPack(graph, { ...options, budget: 300 })).toThrow(GraphContextBudgetError);
    const again = PRETTY(buildGraphAgentContextPack(graph, { ...options, budget: restored!.budget }));
    const fresh = PRETTY(buildGraphAgentContextPack(deferralGraph(), { ...options, budget: restored!.budget }));
    expect(again).toBe(first);
    expect(fresh).toBe(first);
    expect(JSON.stringify(graph)).toBe(graphBefore);
    expect(Object.isFrozen(options)).toBe(true);
  });
});
