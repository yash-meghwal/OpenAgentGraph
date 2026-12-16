/**
 * Direct test pairing in the verification plan. Recorded file-to-file imports (`depends_on` edges whose metadata
 * scannerRelation is "module_dependency", between code_file nodes) supplement the path-ranked likely lists:
 * - recognized tests that directly import a read-first non-test file are placed first in likelyTests (at most three);
 * - non-hub files directly imported by a read-first test are appended to likelyFiles (at most two).
 * Expected lists are written out from the path-scoring rules (three points per goal term contained in the path, two more
 * for a read-first path, ties by path order) and the pairing contract; fixtures are neutral synthetic graphs.
 */
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphEdge, UnifiedCodeGraphNode } from "./codeGraph.js";
import { buildTaskVerificationPlan, type GoalTaskIntent } from "./graphVerificationPlan.js";
import { buildVerificationMap } from "./graphVerificationMap.js";
import type { HarnessWorkspaceMetadata } from "./graphHarnessReadiness.js";

/** Path terms: settle, ledger, balance. */
const GOAL = "settle ledger balance";
/** Path terms that occur in none of the fixture paths below. */
const NEUTRAL_GOAL = "check precision handling";
const A = "src/ledger/settle.ts";
const FLOW = "src/qa/flow.test.ts";
const SETTLE_TEST = "src/ledger/settle.test.ts";
const BALANCE_TEST = "src/ledger/balance.test.ts";
const VIEW = "src/ui/view.ts";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function file(path: string, id = `file:${path}`): UnifiedCodeGraphNode {
  return { id, kind: "code_file", label: path.split(/[\\/]/).pop() ?? path, path };
}

function imports(from: string, to: string, options: { id?: string; fromId?: string; toId?: string } = {}): UnifiedCodeGraphEdge {
  return {
    id: options.id ?? `edge:${from}->${to}`,
    sourceNodeId: options.fromId ?? `file:${from}`,
    targetNodeId: options.toId ?? `file:${to}`,
    kind: "depends_on",
    provenance: "extracted",
    metadata: { scannerRelation: "module_dependency", scannerResolution: "semantic" },
  };
}

function graphOf(nodes: UnifiedCodeGraphNode[], edges: UnifiedCodeGraphEdge[] = []): UnifiedCodeGraph {
  return deepFreeze({
    schemaVersion: "1", workspaceRoot: "/workspace", generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], diagnostics: [], nodes, edges,
  });
}

/** Same nodes and edge endpoints; the import relation is retagged so it no longer qualifies as a recorded file import. */
function withoutRecordedImports(graph: UnifiedCodeGraph): UnifiedCodeGraph {
  return graphOf(graph.nodes, graph.edges.map((edge) => ({ ...edge, metadata: { ...edge.metadata, scannerRelation: "symbol_uses" } })));
}

describe("likely-list eligibility", () => {
  const source = "src/ledger/settle.ts";
  const spec = "src/ledger/settle.spec.ts";
  const declared = "checks/settleScenario.ts";
  const fixtureDir = "tests/fixtures/fixture-ledger";
  const sample = `${fixtureDir}/settle.ts`;
  const fixtureTest = `${fixtureDir}/tests/settle.test.ts`;
  const helper = `${fixtureDir}/tests/settleHelper.ts`;
  const otherFixture = "tests/fixtures/fixture-ledger-extra/settle.test.ts";
  const graph = graphOf([
    file(source), file(spec), { ...file(declared), metadata: { scannerIsTestFile: true } },
    file(sample), file(fixtureTest), file(helper), file(otherFixture),
  ], [imports(spec, source), imports(fixtureTest, source), imports(spec, sample)]);

  it("separates tests from implementation and rejects incidental fixtures before ranking or pairing", () => {
    for (const pathScoring of ["substring", "context-weighted"] as const) {
      const result = buildTaskVerificationPlan({
        graph, goal: "settle ledger tests and fixtures", forcedGoalIntent: "general",
        readFirstPaths: [source, spec, fixtureTest, sample], pathScoring,
      });
      expect(result.likelyFiles).toEqual([source]);
      expect(result.likelyTests).toEqual(expect.arrayContaining([spec, declared]));
      expect(result.likelyTests).toHaveLength(2);
    }
  });

  it("admits a named fixture, without treating its support files as tests or admitting a sibling", () => {
    const result = plan(graph, { goal: "settle fixture-ledger", readFirst: [source] });
    expect(result.likelyFiles).toEqual(expect.arrayContaining([source, sample, helper]));
    expect(result.likelyTests).toContain(fixtureTest);
    expect(result.likelyTests).not.toContain(helper);
    expect(result.likelyTests).not.toContain(otherFixture);
  });

  it("does not pair an unnamed fixture in either direction even when the import is recorded", () => {
    const result = plan(graph, { goal: "review unusual arithmetic", readFirst: [source, spec] });
    expect(result.likelyFiles).toEqual([source]);
    expect(result.likelyTests).toEqual([]);
  });

  it("treats a complete fixture path in a Windows-style goal as an exact reference", () => {
    const goal = `Check "${fixtureTest.replaceAll("/", "\\")}"`;
    const result = plan(graph, { goal, readFirst: [source] });
    expect(result.likelyTests).toContain(fixtureTest);
    expect(result.likelyTests).not.toContain(otherFixture);
    expect(result.likelyFiles).not.toContain(sample);
    expect(result.likelyFiles).not.toContain(helper);
  });
});

function plan(
  graph: UnifiedCodeGraph,
  options: { goal?: string; readFirst?: string[]; intent?: GoalTaskIntent; metadata?: HarnessWorkspaceMetadata } = {},
) {
  const goal = "goal" in options ? options.goal : GOAL;
  return buildTaskVerificationPlan({
    graph,
    goal,
    readFirstPaths: options.readFirst ?? [A],
    metadata: options.metadata,
    verificationMap: buildVerificationMap(graph, options.metadata ?? {}),
    forcedGoalIntent: options.intent ?? "general",
  });
}

const baseNodes = () => [file(A), file(FLOW), file(SETTLE_TEST), file(BALANCE_TEST), file(VIEW)];
/** Path-ranked lists for GOAL with read-first A: A 6+2; both ledger tests 6 in the test lane; FLOW and VIEW 0. */
const OLD_FILES = [A];
const OLD_TESTS = [BALANCE_TEST, SETTLE_TEST];

describe("shared implementation dependencies in weighted context", () => {
  const anchor = "src/ledger.ts";
  const sibling = "src/ledgerView.ts";
  const helper = "src/internal/units.ts";
  const paths = [anchor, sibling, helper, "src/ledgerWizard.ts", "src/util.ts", "src/other.ts", FLOW];
  const shared = [imports(anchor, helper), imports(sibling, helper)];
  const ranked = (edges: UnifiedCodeGraphEdge[], first = [anchor]) => buildTaskVerificationPlan({
    graph: graphOf(paths.map((path) => file(path)), edges),
    goal: "ledger", readFirstPaths: first, pathScoring: "context-weighted", forcedGoalIntent: "general",
  });

  it("promotes one shared implementation without a name match, keeping the first two and test plan intact", () => {
    const before = ranked([]);
    const after = ranked(shared);
    expect(before.likelyFiles).toEqual([anchor, sibling, "src/ledgerWizard.ts"]);
    expect(after.likelyFiles).toEqual([anchor, sibling, helper, "src/ledgerWizard.ts"]);
    expect(after.likelyTests).toEqual(before.likelyTests);
    expect(after.verificationPlan).toEqual(before.verificationPlan);
    expect(ranked([...shared].reverse()).likelyFiles).toEqual(after.likelyFiles);
    expect(plan(graphOf(paths.map((path) => file(path)), shared), { goal: "ledger", readFirst: [anchor] })
      .likelyFiles).not.toContain(helper);
  });

  it("promotes only one dependency, preferring concentrated support and breaking ties by path", () => {
    const alsoShared = [...shared, imports(anchor, "src/util.ts"), imports(sibling, "src/util.ts")];
    expect(ranked(alsoShared).likelyFiles).toEqual(ranked(shared).likelyFiles);
    const edges = [...alsoShared, imports("src/other.ts", helper)];
    expect(ranked(edges).likelyFiles).toEqual([anchor, sibling, "src/util.ts", "src/ledgerWizard.ts"]);
    expect(ranked([...edges].reverse()).likelyFiles).toEqual(ranked(edges).likelyFiles);
  });

  it("requires distinct extracted importers, a read-first anchor and a majority of callers", () => {
    const before = ranked([]).likelyFiles;
    for (const edges of [
      [shared[0]!, shared[0]!],
      [shared[0]!, { ...shared[1]!, provenance: "inferred" as const }],
      [shared[0]!, imports(helper, sibling)],
      [shared[0]!, imports(FLOW, helper)],
      [...shared, imports("src/util.ts", helper), imports("src/other.ts", helper)],
    ]) expect(ranked(edges).likelyFiles).toEqual(before);
    expect(ranked(shared, ["src/util.ts"]).likelyFiles).not.toContain(helper);
  });
});

describe("direct test pairing: importer tests of read-first files", () => {
  it("admits a zero-path-score test that imports read-first A ahead of the path-matched tests and keeps every old member", () => {
    const graph = graphOf(baseNodes(), [imports(FLOW, A)]);
    expect(plan(withoutRecordedImports(graph)).likelyTests).toEqual(OLD_TESTS);
    const paired = plan(graph);
    expect(paired.likelyTests).toEqual([FLOW, BALANCE_TEST, SETTLE_TEST]);
    expect(paired.likelyFiles).toEqual(OLD_FILES);
  });

  it("ranks importer tests by inverse importer count, including tests of a read-first hub, then path score, then path", () => {
    const alpha = "src/core/alpha.ts";
    const hub = "src/core/hub.ts";
    const [ta, tb, th1, th2, th3] = ["ta", "tb", "th1", "th2", "th3"].map((name) => `src/qa/${name}.test.ts`) as [string, string, string, string, string];
    const other = "src/app/x.ts";
    const graph = graphOf([alpha, hub, ta, tb, th1, th2, th3, other].map((path) => file(path)), [
      imports(ta, alpha), imports(tb, alpha), imports(tb, hub), imports(th1, hub), imports(th2, hub), imports(th3, hub), imports(other, hub),
    ]);
    // alpha has 2 importers (1/2 each), hub 5 (1/5 each): tb 0.7, ta 0.5, th1..th3 0.2; at most three are selected.
    const both = plan(graph, { goal: NEUTRAL_GOAL, readFirst: [alpha, hub] });
    expect(both.likelyTests).toEqual([tb, ta, th1]);
    expect(both.likelyFiles).toEqual([alpha, hub]);
    // A hub target still admits its importer tests (downweighted, not rejected): equal strength, so path order.
    expect(plan(graph, { goal: NEUTRAL_GOAL, readFirst: [hub] }).likelyTests).toEqual([tb, th1, th2]);
  });

  it("selects at most three tests, and duplicate nodes or edges of one test take only one slot", () => {
    const alpha = "src/core/alpha.ts";
    const tests = [1, 2, 3, 4, 5].map((index) => `src/qa/t${index}.test.ts`);
    const graph = graphOf([file(alpha), ...tests.map((path) => file(path)), file(tests[0]!, "file:t1-duplicate")], [
      ...tests.map((path) => imports(path, alpha)),
      imports(tests[0]!, alpha, { id: "edge:t1-duplicate", fromId: "file:t1-duplicate" }),
      imports(tests[1]!, alpha, { id: "edge:t2-repeat" }),
    ]);
    expect(plan(graph, { goal: NEUTRAL_GOAL, readFirst: [alpha] }).likelyTests).toEqual(tests.slice(0, 3));
  });

  it("promotes an already-listed test, keeps the unpromoted tail in order and does not refill its selection slot", () => {
    const gamma = "src/qa/gamma.test.ts";
    const zeta = "src/qa/zeta.test.ts";
    const graph = graphOf([...baseNodes(), file(gamma), file(zeta)],
      [imports(SETTLE_TEST, A), imports(FLOW, A), imports(gamma, A), imports(zeta, A)]);
    expect(plan(withoutRecordedImports(graph)).likelyTests).toEqual(OLD_TESTS);
    // Four importers of A share 1/4; settle.test leads on path score; flow and gamma follow by path; zeta is not selected.
    const paired = plan(graph);
    expect(paired.likelyTests).toEqual([SETTLE_TEST, FLOW, gamma, BALANCE_TEST]);
    expect(paired.likelyTests).not.toContain(zeta);
    for (const member of OLD_TESTS) expect(paired.likelyTests).toContain(member);
    expect(paired.likelyFiles).toEqual(OLD_FILES);
  });

  it("ranks importer tests by exact computed strength, so a test weaker by 1/2351330730 does not tie and win on path order", () => {
    // Five read-first non-test files with 41, 73, 43, 126 and 145 distinct importers: the test that imports each one plus
    // non-test fillers taken from one shared pool of 144. z.test imports the first two: 1/41 + 1/73 = 114/2993. a.test imports
    // the last three: 1/43 + 1/126 + 1/145 = 29923/785610. 114 * 785610 - 29923 * 2993 = 1, so z.test is stronger by exactly
    // 1/(2993 * 785610) = 1/2351330730, less than one 1e-9 rounding step. Both paths score 0 for the goal and a.test comes
    // first in path order, so only the strength comparison can put z.test first.
    expect(114 * 785_610 - 29_923 * 2_993).toBe(1);
    expect(Math.round((1 / 41 + 1 / 73) * 1e9)).toBe(Math.round((1 / 43 + 1 / 126 + 1 / 145) * 1e9));
    const stronger = "src/qa/z.test.ts";
    const weaker = "src/qa/a.test.ts";
    const targets = [[41, stronger], [73, stronger], [43, weaker], [126, weaker], [145, weaker]] as const;
    const target = (degree: number) => `src/core/d${degree}.ts`;
    const readFirst = targets.map(([degree]) => target(degree));
    const fillers = Array.from({ length: 144 }, (_, index) => `src/pool/f${String(index + 1).padStart(3, "0")}.ts`);
    const nodes = [...readFirst, stronger, weaker, ...fillers].map((path) => file(path));
    const edges = targets.flatMap(([degree, test]) => [
      imports(test, target(degree)),
      ...fillers.slice(0, degree - 1).map((filler) => imports(filler, target(degree))),
    ]);
    const graph = graphOf(nodes, edges);
    const before = JSON.stringify(graph);
    const reference = plan(graph, { goal: NEUTRAL_GOAL, readFirst });
    expect(reference.likelyTests).toEqual([stronger, weaker]);
    // Read-first, node and edge order, duplicate nodes/edges/read-first spellings and frozen input give the same plan.
    const variants: Array<{ graph: UnifiedCodeGraph; readFirst: string[] }> = [
      { graph, readFirst: [...readFirst].reverse() },
      { graph, readFirst: [readFirst[4]!, readFirst[0]!, readFirst[3]!, readFirst[1]!, readFirst[2]!] },
      { graph: graphOf([...nodes].reverse(), [...edges].reverse()), readFirst: [readFirst[2]!, readFirst[4]!, readFirst[0]!, readFirst[3]!, readFirst[1]!] },
      {
        graph: graphOf([...nodes, file(weaker, "file:a-duplicate")], [...edges,
          imports(weaker, target(43), { id: "edge:a-duplicate", fromId: "file:a-duplicate" }), imports(stronger, target(41), { id: "edge:z-repeat" })]),
        readFirst: [...readFirst, `./${readFirst[0]!}`, readFirst[3]!.replace(/\//g, "\\")],
      },
    ];
    for (const [index, variant] of variants.entries()) {
      expect(plan(variant.graph, { goal: NEUTRAL_GOAL, readFirst: variant.readFirst }), `variant ${index}`).toEqual(reference);
    }
    expect(JSON.stringify(graph)).toBe(before);
  });
});

describe("direct test pairing: files imported by read-first tests", () => {
  it("admits a singly imported dependency of a read-first test in a two-file and a three-file graph", () => {
    const runner = "src/money/round.test.ts";
    const target = "src/money/round.ts";
    const two = graphOf([file(runner), file(target)], [imports(runner, target)]);
    expect(plan(withoutRecordedImports(two), { goal: NEUTRAL_GOAL, readFirst: [runner] }).likelyFiles).toEqual([]);
    const pairedTwo = plan(two, { goal: NEUTRAL_GOAL, readFirst: [runner] });
    expect(pairedTwo.likelyFiles).toEqual([target]);
    expect(pairedTwo.likelyTests).toEqual([]);
    const three = graphOf([file(runner), file(target), file(VIEW)], [imports(runner, target)]);
    expect(plan(three, { goal: NEUTRAL_GOAL, readFirst: [runner] }).likelyFiles).toEqual([target]);
  });

  it("excludes a genuinely high-degree dependency, while duplicate edges and nodes do not manufacture a hub", () => {
    const runner = "src/flow/run.test.ts";
    const hub = "src/lib/hub.ts";
    const solo = "src/lib/solo.ts";
    const padding = Array.from({ length: 20 }, (_, index) => `src/pad/p${String(index + 1).padStart(2, "0")}.ts`);
    // 25 distinct code files: hub threshold max(2, ceil(2.5)) = 3. The hub has three distinct importers; solo has one importer
    // recorded four times (three repeated edges and an edge to a duplicate node of the same path).
    const graph = graphOf([file(runner), file(hub), file(solo), file(solo, "file:solo-duplicate"), file("src/app/one.ts"), file("src/app/two.ts"),
      ...padding.map((path) => file(path))], [
      imports(runner, hub), imports("src/app/one.ts", hub), imports("src/app/two.ts", hub),
      imports(runner, solo), imports(runner, solo, { id: "edge:solo-2" }), imports(runner, solo, { id: "edge:solo-3" }),
      imports(runner, solo, { id: "edge:solo-duplicate-node", toId: "file:solo-duplicate" }),
    ]);
    expect(plan(graph, { goal: NEUTRAL_GOAL, readFirst: [runner] }).likelyFiles).toEqual([solo]);
  });

  it("appends at most two dependencies after the unchanged path-ranked prefix, counting already-listed ones without refilling", () => {
    const runner = "src/qa/run.test.ts";
    const listed = "src/ledger/balance.ts";
    const [b2, b3] = ["src/lib/b2.ts", "src/lib/b3.ts"] as [string, string];
    const graph = graphOf([file(runner), file(listed), file(b2), file(b3)], [imports(runner, listed), imports(runner, b2), imports(runner, b3)]);
    // Path-ranked: balance.ts 6 (ledger, balance). Selection: balance.ts (path score), then b2; b3 is not added.
    expect(plan(withoutRecordedImports(graph), { readFirst: [runner] }).likelyFiles).toEqual([listed]);
    expect(plan(graph, { readFirst: [runner] }).likelyFiles).toEqual([listed, b2]);
  });

  it("keeps the security collector's twelve-entry prefix and appends two of four dependencies", () => {
    const runner = "src/security/flow.test.ts";
    const files = Array.from({ length: 12 }, (_, index) => `src/security/s${String(index + 1).padStart(2, "0")}.ts`);
    const deps = ["src/lib/b1.ts", "src/lib/b2.ts", "src/lib/b3.ts", "src/lib/b4.ts"];
    const graph = graphOf([file(runner), ...files.map((path) => file(path)), ...deps.map((path) => file(path))],
      deps.map((path) => imports(runner, path)));
    const options = { goal: "harden security checks", readFirst: [runner], intent: "security" as const };
    // The read-first test is not a likely file; all twelve ranked source files survive before pairing.
    const oldPrefix = files;
    expect(plan(withoutRecordedImports(graph), options).likelyFiles).toEqual(oldPrefix);
    const paired = plan(graph, options);
    expect(paired.likelyFiles).toEqual([...oldPrefix, deps[0], deps[1]]);
    expect(paired.likelyTests).toEqual([runner]);
  });
});

describe("direct test pairing: relations that do not qualify", () => {
  it("ignores two-hop, reverse, same-directory, community, wrong-metadata, wrong-kind and symbol-only relations", () => {
    const mid = "src/lib/mid.ts";
    const twoHop = "src/qa/two.test.ts";
    const reverse = "src/qa/rev.test.ts";
    const sameDirectory = "src/ledger/peer.test.ts";
    const community = "src/qa/comm.test.ts";
    const wrongMetadata = "src/qa/meta.test.ts";
    const noMetadata = "src/qa/nometa.test.ts";
    const wrongKind = "src/qa/kind.test.ts";
    const symbolOnly = "src/qa/sym.test.ts";
    const nodes: UnifiedCodeGraphNode[] = [file(A), file(mid), file(twoHop), file(reverse), file(sameDirectory), file(community), file(wrongMetadata),
      file(noMetadata), file(wrongKind), file(symbolOnly), { id: "sym:check", kind: "symbol", label: "checkSettle (function)", path: symbolOnly },
      { id: "community:core", kind: "community", label: "src" }];
    const edges: UnifiedCodeGraphEdge[] = [
      imports(twoHop, mid), imports(mid, A), imports(A, reverse),
      { id: "edge:comm-a", sourceNodeId: `file:${A}`, targetNodeId: "community:core", kind: "belongs_to", provenance: "extracted" },
      { id: "edge:comm-t", sourceNodeId: `file:${community}`, targetNodeId: "community:core", kind: "belongs_to", provenance: "extracted" },
      { ...imports(wrongMetadata, A), metadata: { scannerRelation: "symbol_uses" } },
      { ...imports(noMetadata, A), metadata: undefined },
      { ...imports(wrongKind, A), kind: "references" },
      imports(symbolOnly, A, { id: "edge:symbol-only", fromId: "sym:check" }),
    ];
    const graph = graphOf(nodes, edges);
    // Path-ranked: A 8 in files; peer.test 3 (ledger) in tests. Nothing qualifies for pairing.
    const result = plan(graph);
    expect(result.likelyTests).toEqual([sameDirectory]);
    expect(result.likelyFiles).toEqual([A]);
    expect(result).toEqual(plan(withoutRecordedImports(graph)));
  });

  it("pairs a .spec.ts importer as a test without adding it to likely files", () => {
    const spec = "src/qa/flow.spec.ts";
    const graph = graphOf([...baseNodes(), file(spec)], [imports(spec, A)]);
    expect(plan(graph).likelyTests).toEqual([spec, ...OLD_TESTS]);
    expect(plan(graph).likelyFiles).toEqual(OLD_FILES);
  });
});

describe("direct test pairing: identity, robustness and immutability", () => {
  it("ignores missing endpoints and unusable paths", () => {
    const graph = graphOf([...baseNodes(), file("", "file:empty"), file("   ", "file:blank"),
      { id: "file:pathless", kind: "code_file", label: "pathless.test.ts" }], [
      imports(FLOW, A),
      imports("missing", A, { fromId: "file:missing" }),
      imports(FLOW, "gone", { toId: "file:gone" }),
      imports("empty", A, { fromId: "file:empty" }),
      imports("blank", A, { fromId: "file:blank" }),
      imports("pathless", A, { fromId: "file:pathless" }),
    ]);
    expect(plan(graph).likelyTests).toEqual([FLOW, BALANCE_TEST, SETTLE_TEST]);
  });

  it("gives the same plan for duplicate nodes, edges and read-first spellings and for shuffled input order, and never mutates the graph", () => {
    const graph = graphOf(baseNodes(), [imports(FLOW, A)]);
    const reference = plan(graph);
    const noisy = graphOf([...baseNodes(), file(FLOW, "file:flow-duplicate")].reverse(), [
      imports(FLOW, A, { id: "edge:flow-repeat" }), imports(FLOW, A, { id: "edge:flow-duplicate", fromId: "file:flow-duplicate" }), imports(FLOW, A),
    ].reverse());
    const before = JSON.stringify(noisy);
    expect(plan(noisy, { readFirst: [A, `./${A}`, A.replace(/\//g, "\\")] })).toEqual(reference);
    expect(JSON.stringify(noisy)).toBe(before);
    expect(plan(graph)).toEqual(reference);
  });

  it("normalizes backslashes and a leading ./ without folding case", () => {
    const upper = "src/ledger/Settle.ts";
    const windowsTest = "src\\qa\\win.test.ts";
    const caseTest = "src/qa/case.test.ts";
    const graph = graphOf([file(A), file(upper), file(windowsTest, "file:win"), file(caseTest)],
      [imports("win", A, { fromId: "file:win" }), imports(caseTest, upper)]);
    for (const readFirst of [[A], ["src\\ledger\\settle.ts"], ["./src/ledger/settle.ts"]]) {
      expect(plan(graph, { readFirst }).likelyTests, readFirst[0]).toEqual(["src/qa/win.test.ts"]);
    }
    expect(plan(graph, { readFirst: ["src/ledger/SETTLE.ts"] }).likelyTests).toEqual([]);
  });

  it("ignores every relationship of a code-file ID recorded with two different paths, while valid pairing still works", () => {
    const core = "src/core/engine.ts";
    const pairedTest = "src/qa/engine.test.ts";
    const runner = "src/qa/runner.test.ts";
    const util = "src/lib/util.ts";
    const [ghostA, ghostB] = ["src/qa/ghost.test.ts", "src/legacy/ghost.test.ts"] as [string, string];
    const [phantomA, phantomB] = ["src/lib/phantom.ts", "src/old/phantom.ts"] as [string, string];
    const readFirst = [core, runner];
    const options = { goal: NEUTRAL_GOAL, readFirst };
    const valid = [file(core), file(pairedTest), file(runner), file(util)];
    // Qualifying edges for both channels: the "file:ghost" ID imports read-first core; read-first runner imports "file:phantom".
    const edges = [imports(pairedTest, core), imports(runner, util),
      imports("ghost", core, { fromId: "file:ghost" }), imports(runner, "phantom", { toId: "file:phantom" })];
    // Control: with one path per ID the same edges pair ghost.test with core (1/2 each) and phantom.ts with runner.
    const unambiguous = plan(graphOf([...valid, file(ghostA, "file:ghost"), file(phantomA, "file:phantom")], edges), options);
    expect(unambiguous.likelyTests).toEqual([pairedTest, ghostA]);
    expect(unambiguous.likelyFiles).toEqual([core, phantomA, util]);
    // Each ID recorded with two different paths: its edges admit nothing; the valid pairs remain.
    const conflicted = graphOf([...valid, file(ghostA, "file:ghost"), file(ghostB, "file:ghost"), file(phantomA, "file:phantom"),
      file(phantomB, "file:phantom")], edges);
    const result = plan(conflicted, options);
    expect(result.likelyTests).toEqual([pairedTest]);
    expect(result.likelyFiles).toEqual([core, util]);
    // The goal admits none of these paths through the path-ranked lists.
    const pathRanked = plan(withoutRecordedImports(conflicted), options);
    expect(pathRanked.likelyTests).toEqual([]);
    expect(pathRanked.likelyFiles).toEqual([core]);
    // Reversed conflicting order plus a later duplicate of an earlier path: the conflict stays ignored.
    const reordered = graphOf([file(ghostB, "file:ghost"), file(ghostA, "file:ghost"), file(phantomB, "file:phantom"), file(phantomA, "file:phantom"),
      ...valid, file(ghostB, "file:ghost"), file(phantomB, "file:phantom")], [...edges].reverse());
    const before = JSON.stringify(reordered);
    expect(plan(reordered, { goal: NEUTRAL_GOAL, readFirst: [...readFirst].reverse() })).toEqual(result);
    expect(JSON.stringify(reordered)).toBe(before);
  });
});

describe("direct test pairing: unchanged plans and compatibility", () => {
  const graph = () => graphOf(baseNodes(), [imports(FLOW, A)]);

  it("keeps deterministic separate lists for no goal, a whitespace goal, empty read-first paths and no qualifying edges", () => {
    // Without path terms every eligible candidate is kept in its own list.
    const allFiles = [A, VIEW];
    const allTests = [BALANCE_TEST, SETTLE_TEST, FLOW];
    for (const goal of [undefined, "   "]) {
      const result = plan(graph(), { goal });
      expect(result.likelyFiles, String(goal)).toEqual(allFiles);
      expect(result.likelyTests, String(goal)).toEqual(allTests);
      expect(result, String(goal)).toEqual(plan(withoutRecordedImports(graph()), { goal }));
    }
    const noReadFirst = plan(graph(), { readFirst: [] });
    expect(noReadFirst.likelyFiles).toEqual([A]);
    expect(noReadFirst.likelyTests).toEqual(OLD_TESTS);
    expect(noReadFirst).toEqual(plan(withoutRecordedImports(graph()), { readFirst: [] }));
    const unqualified = plan(withoutRecordedImports(graph()));
    expect(unqualified.likelyFiles).toEqual(OLD_FILES);
    expect(unqualified.likelyTests).toEqual(OLD_TESTS);
  });

  it("keeps command scope, install permission, docs, risk notes and assumptions from the path-ranked lists", () => {
    const runner = "src/app/main.test.ts";
    const backend = "packages/backend/src/db.ts";
    const metadata: HarnessWorkspaceMetadata = {
      packageScripts: { test: "vitest run" },
      workspacePackageScripts: { "packages/backend/package.json": { "test:unit": "vitest run src" } },
    };
    const paired = graphOf([file(runner), file(backend)], [imports(runner, backend)]);
    const options = { goal: NEUTRAL_GOAL, readFirst: [runner], metadata };
    const control = plan(withoutRecordedImports(paired), options);
    const result = plan(paired, options);
    expect(control.likelyFiles).toEqual([]);
    expect(result.likelyFiles).toEqual([backend]);
    expect(result.likelyTests).toEqual(control.likelyTests);
    for (const key of ["suggestedCommands", "docsToCheck", "riskNotes", "unsupportedAssumptions", "verificationPlan", "goalIntent"] as const) {
      expect(result[key], key).toEqual(control[key]);
    }
    expect(result.unsupportedAssumptions.some((note) => note.includes("packages/backend"))).toBe(false);
  });
});
