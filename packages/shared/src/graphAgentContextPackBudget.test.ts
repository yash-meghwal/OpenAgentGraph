/**
 * Context budgets are hard limits on the measured output (JavaScript string length, i.e. UTF-16 code units):
 * a caller gets a pack whose rendered representation fits, or an explicit GraphContextBudgetError. Never an
 * oversized success, never a silently raised budget. Every length below is measured on the actual string.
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

const ROOT = "C:\\Users\\demo\\project";

/** A frozen synthetic graph large enough that the untrimmed pack is several kilobytes. */
function bigGraph(extraLabel = ""): UnifiedCodeGraph {
  const nodes: UnifiedCodeGraphNode[] = [];
  for (let index = 0; index < 14; index += 1) {
    nodes.push({
      id: `file:src/module${index}.ts`, kind: "code_file", label: `module${index}.ts${extraLabel}`, path: `src/module${index}.ts`,
      metadata: { scannerImportCount: 2, scannerUnresolvedDependencyCount: 1, scannerUnresolvedDependencies: `./missing/part${index}${"x".repeat(60)}.js` },
    });
    nodes.push({ id: `sym:handler${index}`, kind: "symbol", label: `handleInvoice${index}${extraLabel}`, path: `src/module${index}.ts` });
    nodes.push({ id: `doc:guide${index}`, kind: "doc_file", label: `Invoice guide ${index}`, path: `docs/invoice-guide-${index}.md` });
    nodes.push({ id: `docsec:guide${index}`, kind: "doc_section", label: `Invoice handling ${index}${extraLabel}`, path: `docs/invoice-guide-${index}.md` });
  }
  nodes.push({ id: "file:unknown", kind: "code_file", label: "unknown.ts", path: "src/unknown.ts", metadata: { scannerImportCount: 1 } });
  nodes.push({ id: "test:invoice", kind: "code_file", label: "invoice.test.ts", path: "tests/invoice.test.ts" });
  const edges = nodes
    .filter((node) => node.kind === "symbol")
    .map((node, index) => ({
      id: `e${index}`, sourceNodeId: node.id, targetNodeId: `file:src/module${index}.ts`, kind: "belongs_to" as const,
      provenance: "extracted" as const, source: "typescript",
    }));
  return {
    schemaVersion: "1", workspaceRoot: ROOT, generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], nodes, edges, diagnostics: [],
  };
}

const GOAL = "handle invoice totals in module tests";

function attempt(options: GraphAgentContextPackOptions, graph: UnifiedCodeGraph = bigGraph()) {
  try {
    return { pack: buildGraphAgentContextPack(graph, { goal: GOAL, includeVerification: true, ...options }) } as const;
  } catch (error) {
    return { error: error as Error & { requestedBudget?: number; measuredSize?: number; code?: string } } as const;
  }
}

/** The fully trimmed size for a representation: the measured size reported by a budget that cannot fit. */
function trimmedSize(options: GraphAgentContextPackOptions = {}, graph?: UnifiedCodeGraph) {
  const outcome = attempt({ ...options, budget: 100 }, graph);
  expect("error" in outcome, "budget 100 must be insufficient").toBe(true);
  return (outcome as { error: { measuredSize: number } }).error.measuredSize;
}

/**
 * The exact boundary: the smallest budget whose fully trimmed rendering fits. The rendering embeds the budget value
 * itself ("budget": N and the truncation warning), so a size measured at one budget can differ by its digit count
 * from the size at another; iterate from the trimmed size to that fixed point.
 */
function boundary(options: GraphAgentContextPackOptions = {}, graph?: UnifiedCodeGraph) {
  let candidate = trimmedSize(options, graph);
  for (let step = 0; step < 4; step += 1) {
    const outcome = attempt({ ...options, budget: candidate }, graph);
    if ("pack" in outcome) return candidate;
    candidate = outcome.error.measuredSize!;
  }
  throw new Error("no fitting boundary found");
}

/** Descents allowed below a reported size when looking for an observed fit/fail pair. */
const OBSERVED_BOUNDARY_STEPS = 2000;

/**
 * GraphContextBudgetError.measuredSize is the size after the implemented trim sequence, not a proven minimum: trimming can
 * add warning/accounting overhead, so a smaller budget may still fit. From the fitting reported size, descend one
 * character at a time (bounded; monotonicity is not assumed), asserting that every observed success fits its own budget
 * and reports its compact JSON length, until a fitting B / failing B - 1 pair is observed. That pair is an observed
 * boundary, not a global minimum. Observations are logged.
 */
function observedBoundary(
  label: string,
  options: GraphAgentContextPackOptions = {},
  graph?: UnifiedCodeGraph,
  render: (pack: GraphAgentContextPack) => string = (pack) => JSON.stringify(pack),
) {
  const reported = boundary(options, graph);
  const observations: Array<{ budget: number; fit: boolean; length?: number; measuredSize?: number }> = [];
  let budget = reported;
  let outcome = attempt({ ...options, budget }, graph);
  for (let step = 0; step <= OBSERVED_BOUNDARY_STEPS; step += 1) {
    expect("pack" in outcome, `${label}: budget ${budget} fits`).toBe(true);
    const pack = (outcome as { pack: GraphAgentContextPack }).pack;
    const length = render(pack).length;
    observations.push({ budget, fit: true, length });
    expect(length, `${label}: the success at ${budget} fits its own budget`).toBeLessThanOrEqual(budget);
    expect(pack.estimatedSize, `${label}: estimatedSize at ${budget}`).toBe(JSON.stringify(pack).length);
    const below = attempt({ ...options, budget: budget - 1 }, graph);
    if ("error" in below) {
      observations.push({ budget: budget - 1, fit: false, measuredSize: below.error.measuredSize });
      expect(below.error).toBeInstanceOf(GraphContextBudgetError);
      expect(below.error.requestedBudget).toBe(budget - 1);
      expect(below.error.measuredSize!).toBeGreaterThan(budget - 1);
      console.info(`[observed budget boundary] ${label} ${JSON.stringify({ reported, observed: budget, descents: step,
        observations: observations.length <= 6 ? observations : [...observations.slice(0, 3), ...observations.slice(-3)] })}`);
      return { reported, observed: budget, descents: step, observations };
    }
    budget -= 1;
    outcome = below;
  }
  throw new Error(`${label}: no fitting B / failing B - 1 pair within ${OBSERVED_BOUNDARY_STEPS} descents below ${reported}`);
}

describe("context budgets are enforced on the measured output", () => {
  it("never returns an oversized successful pack and never raises the requested budget", () => {
    for (const budget of [40, 500, 1500, 2000, 3000]) {
      const outcome = attempt({ budget });
      if ("pack" in outcome) {
        expect(JSON.stringify(outcome.pack).length, `budget ${budget}`).toBeLessThanOrEqual(budget);
        expect(outcome.pack.budget, `budget ${budget}`).toBe(budget);
      } else {
        expect(outcome.error).toBeInstanceOf(GraphContextBudgetError);
        expect(outcome.error.code).toBe("context_budget_insufficient");
        expect(outcome.error.requestedBudget).toBe(budget);
        expect(outcome.error.measuredSize!).toBeGreaterThan(budget);
      }
    }
  });

  it("fits at the reported trimmed size (estimatedSize = final compact JSON length); bounded descent observes a fit/fail pair", () => {
    const minimum = boundary();
    const fits = attempt({ budget: minimum });
    expect("pack" in fits).toBe(true);
    const pack = (fits as { pack: GraphAgentContextPack }).pack;
    const serialized = JSON.stringify(pack);
    expect(serialized.length).toBeLessThanOrEqual(minimum);
    expect(pack.estimatedSize).toBe(serialized.length);
    expect(pack.truncated).toBe(true);
    // The reported size is not a proven minimum: observe the boundary below it instead of asserting that B - 1 fails.
    const observed = observedBoundary("compact JSON");
    expect(observed.reported).toBe(minimum);
    expect(observed.observed).toBeLessThanOrEqual(minimum);
  });

  it("trims lower-priority content under pressure but keeps summaries, warnings and qualifications", () => {
    const full = attempt({ budget: 1_000_000 });
    expect("pack" in full).toBe(true);
    const fullPack = (full as { pack: GraphAgentContextPack }).pack;
    const minimum = trimmedSize();
    const budget = Math.floor((minimum + JSON.stringify(fullPack).length) / 2);
    const pressured = attempt({ budget });
    expect("pack" in pressured).toBe(true);
    const pack = (pressured as { pack: GraphAgentContextPack }).pack;
    expect(JSON.stringify(pack).length).toBeLessThanOrEqual(budget);
    expect(pack.truncated).toBe(true);
    const ev = pack.dependencyEvidence;
    expect(ev.filesWithUnresolved).toBe(fullPack.dependencyEvidence.filesWithUnresolved);
    expect(ev.unresolvedOccurrenceCount).toBe(fullPack.dependencyEvidence.unresolvedOccurrenceCount);
    expect(ev.occurrenceCountIsLowerBound).toBe(true);
    expect(ev.filesWithUnknownResult).toBe(1);
    expect(ev.files.length + ev.omittedFileCount + ev.detailOmittedByBudget).toBe(ev.filesWithUnresolved);
    expect(pack.coverageWarnings?.map((w) => w.code)).toEqual(expect.arrayContaining(["unresolved_dependencies_recorded", "dependency_result_unknown"]));
    expect(pack.provenanceSummary).toEqual(fullPack.provenanceSummary);
    expect(pack.supportMatrix).toEqual(fullPack.supportMatrix);
  });

  it("keeps each task-critical source/test entry actionable or reports it; never only the reservation list", () => {
    const base = bigGraph();
    const graph: UnifiedCodeGraph = {
      ...base,
      nodes: [
        ...base.nodes,
        { id: "file:caps", kind: "code_file", label: "fileCapabilities.ts", path: "src/security/fileCapabilities.ts" },
        { id: "file:capstest", kind: "code_file", label: "fileCapabilities.security.test.ts", path: "tests/fileCapabilities.security.test.ts" },
        { id: "sym:caps", kind: "symbol", label: "checkFileCapabilities", path: "src/security/fileCapabilities.ts" },
      ],
    };
    const options = { goal: "security file capabilities check", intent: "security" as const };
    const minimum = boundary(options, graph);
    const pack = (attempt({ ...options, budget: minimum }, graph) as { pack: GraphAgentContextPack }).pack;
    expect(pack.reservedCriticalPaths?.length ?? 0).toBeGreaterThan(0);
    const actionable = new Set([
      ...pack.readFirstNodes.map((node) => node.path ?? ""),
      ...(pack.taskVerification?.likelyFiles ?? []),
      ...(pack.taskVerification?.likelyTests ?? []),
    ]);
    const reported = (pack.coverageWarnings ?? []).filter((w) => w.code === "critical_path_truncated").map((w) => w.detail).join("\n");
    for (const reserved of pack.reservedCriticalPaths ?? []) {
      expect(actionable.has(reserved) || reported.includes(reserved), reserved).toBe(true);
    }
  });

  it("counts UTF-16 code units of the escaped output, including astral and multiline text", () => {
    const graph = bigGraph(' "quoted" \\ back 𝄞 ünï');
    const goal = 'Ünïcödé 𝄞 "quoted" \\ path\nsecond line';
    const minimum = boundary({ goal }, graph);
    const fits = attempt({ goal, budget: minimum }, graph);
    expect("pack" in fits).toBe(true);
    const serialized = JSON.stringify((fits as { pack: GraphAgentContextPack }).pack);
    expect(serialized.length).toBeLessThanOrEqual(minimum);
    expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(serialized.length); // the unit is not UTF-8 bytes
    expect(observedBoundary("compact JSON, UTF-16 goal", { goal }, graph).reported).toBe(minimum);
  });

  it("measures the caller's rendered representation (Markdown or consumer-extended JSON), not the compact pack", () => {
    const markdown = (pack: GraphAgentContextPack) => renderGraphAgentContextMarkdown(pack);
    const mdMinimum = boundary({ renderForBudget: markdown, budgetRepresentation: "Markdown" });
    const mdFits = attempt({ renderForBudget: markdown, budgetRepresentation: "Markdown", budget: mdMinimum });
    expect("pack" in mdFits).toBe(true);
    const rendered = markdown((mdFits as { pack: GraphAgentContextPack }).pack);
    expect(rendered.length).toBeLessThanOrEqual(mdMinimum);
    expect(rendered).toMatch(/Truncated: yes/);
    expect(rendered).toMatch(/Dependency evidence: \d+\+ unresolved/);
    expect(observedBoundary("Markdown", { renderForBudget: markdown, budgetRepresentation: "Markdown" }, undefined, markdown).reported)
      .toBe(mdMinimum);

    const extended = (pack: GraphAgentContextPack) => JSON.stringify({ ...pack, fromCache: false, consumerNote: "x".repeat(200) }, null, 2);
    const compactFull = JSON.stringify((attempt({ budget: 1_000_000 }) as { pack: GraphAgentContextPack }).pack).length;
    const outcome = attempt({ renderForBudget: extended, budgetRepresentation: "pretty JSON", budget: compactFull + 10 });
    if ("pack" in outcome) {
      expect(extended(outcome.pack).length).toBeLessThanOrEqual(compactFull + 10);
    } else {
      expect(outcome.error.requestedBudget).toBe(compactFull + 10);
    }
  });

  it("rejects non-positive, fractional, non-finite and unsafe budgets", () => {
    for (const budget of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => buildGraphAgentContextPack(bigGraph(), { budget }), String(budget)).toThrow(/budget/i);
    }
  });
});

const CAPS_TEST = "tests/fileCapabilities.security.test.ts";
const CRITICAL = [CAPS_TEST, "src/security/fileCapabilities.ts", "src/security/preload.ts", "src/security/securityPolicy.ts"];
const SECURITY_OPTIONS = { goal: "security file capabilities check", intent: "security" as const, includeVerification: false };
const MARKDOWN_OPTIONS = { renderForBudget: renderGraphAgentContextMarkdown, budgetRepresentation: "Markdown" };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Frozen graph, no edges: path A has two projections (code_file and test, distinct IDs); B, C and D have one each. */
function criticalGraph(duplicateProjection: boolean): UnifiedCodeGraph {
  const nodes: UnifiedCodeGraphNode[] = [
    { id: "file:caps-test", kind: "code_file", label: "fileCapabilities.security.test.ts", path: CAPS_TEST },
    ...(duplicateProjection
      ? [{ id: "test:caps-test", kind: "test", label: "fileCapabilities.security.test.ts", path: CAPS_TEST } as UnifiedCodeGraphNode]
      : []),
    { id: "file:caps", kind: "code_file", label: "fileCapabilities.ts", path: "src/security/fileCapabilities.ts" },
    { id: "file:preload", kind: "code_file", label: "preload.ts", path: "src/security/preload.ts" },
    { id: "file:policy", kind: "code_file", label: "securityPolicy.ts", path: "src/security/securityPolicy.ts" },
  ];
  return deepFreeze({
    schemaVersion: "1", workspaceRoot: "/workspace", generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], nodes, edges: [], diagnostics: [],
  });
}

/** Paths an agent can act on in a compact JSON document: read-first nodes, likely files and likely tests. */
function actionableFromJson(document: string) {
  const parsed = JSON.parse(document) as GraphAgentContextPack;
  return new Set([
    ...parsed.readFirstNodes.map((node) => node.path ?? ""),
    ...(parsed.taskVerification?.likelyFiles ?? []),
    ...(parsed.taskVerification?.likelyTests ?? []),
  ].filter(Boolean));
}

/**
 * A strict boundary for small graphs: B fits and B - 1 fails. The fixed-point boundary is not always the smallest
 * fitting budget: the first path-recorded trim adds the context_budget_truncated warning and truncatedPaths to compact
 * JSON, which can outweigh the entries removed, so a less-trimmed pack fits below the fully trimmed size. Descend.
 */
function strictBoundary(options: GraphAgentContextPackOptions, graph: UnifiedCodeGraph) {
  let candidate = boundary(options, graph);
  for (let step = 0; step < 3000; step += 1) {
    if ("error" in attempt({ ...options, budget: candidate - 1 }, graph)) return candidate;
    candidate -= 1;
  }
  throw new Error("no strict boundary found");
}

/** Total entries in the trimmable lists, to show that a pack was actually trimmed. */
function listEntries(pack: GraphAgentContextPack) {
  return pack.readFirstNodes.length + pack.communities.length + pack.relevantDocs.length + pack.risks.length
    + pack.retrievalHints.length + pack.suggestedQueries.length;
}

/** The same surfaces in a Markdown document: "## Read first" entries and "### Likely files and tests" entries only. */
function actionableFromMarkdown(document: string) {
  const paths = [...document.matchAll(/^- \[[^\]\n]+\] [^\n]*\(`([^`\n]+)`\) — `[^`\n]+`$/gm)].map((match) => match[1]!);
  const likely = document.split("\n### Likely files and tests\n")[1]?.split("\n\n")[0] ?? "";
  paths.push(...[...likely.matchAll(/^- (?:test: )?`([^`\n]+)`$/gm)].map((match) => match[1]!));
  return new Set(paths);
}

describe("distinct critical paths stay actionable under budget trimming", () => {
  it("setup: one path has two read-first projections; all four distinct paths are reserved and actionable untrimmed", () => {
    const outcome = attempt({ ...SECURITY_OPTIONS, budget: 1_000_000 }, criticalGraph(true));
    expect("pack" in outcome).toBe(true);
    const pack = (outcome as { pack: GraphAgentContextPack }).pack;
    // Observed ordering and reservation, recorded in the run log rather than assumed.
    console.info(`[critical-path setup] readFirst=${JSON.stringify(pack.readFirstNodes.map((node) => `${node.kind}:${node.path}`))} `
      + `reserved=${JSON.stringify(pack.reservedCriticalPaths)}`);
    expect([...(pack.reservedCriticalPaths ?? [])].sort()).toEqual([...CRITICAL].sort());
    const projections = pack.readFirstNodes.filter((node) => node.path === CAPS_TEST);
    expect(projections.map((node) => node.kind).sort()).toEqual(["code_file", "test"]);
    expect(new Set(projections.map((node) => node.id)).size).toBe(2);
    expect(pack.readFirstNodes.length).toBeGreaterThan(CRITICAL.length);
    expect(pack.taskVerification).toBeUndefined();
    const actionable = actionableFromJson(JSON.stringify(pack));
    for (const path of CRITICAL) expect(actionable.has(path), path).toBe(true);
  });

  const cases = [
    { name: "duplicate projections without verification", duplicateProjection: true, includeVerification: false },
    { name: "duplicate-free control without verification", duplicateProjection: false, includeVerification: false },
    { name: "verification-enabled control with duplicate projections", duplicateProjection: true, includeVerification: true },
  ];
  for (const testCase of cases) {
    for (const markdown of [false, true]) {
      const format = markdown ? "Markdown" : "compact JSON";
      it(`${testCase.name} (${format}): every originally reserved path stays actionable at the boundary; one short fails`, () => {
        const graph = criticalGraph(testCase.duplicateProjection);
        const options: GraphAgentContextPackOptions = {
          ...SECURITY_OPTIONS, includeVerification: testCase.includeVerification, ...(markdown ? MARKDOWN_OPTIONS : {}),
        };
        const untrimmed = attempt({ ...options, budget: 1_000_000 }, graph);
        expect("pack" in untrimmed).toBe(true);
        const untrimmedPack = (untrimmed as { pack: GraphAgentContextPack }).pack;
        // The untrimmed critical set, not whatever the trimmed result happens to declare.
        const critical = [...(untrimmedPack.reservedCriticalPaths ?? [])];
        expect([...critical].sort()).toEqual([...CRITICAL].sort());

        const minimum = strictBoundary(options, graph);
        const fits = attempt({ ...options, budget: minimum }, graph);
        expect("pack" in fits).toBe(true);
        const pack = (fits as { pack: GraphAgentContextPack }).pack;
        const rendered = markdown ? renderGraphAgentContextMarkdown(pack) : JSON.stringify(pack);
        expect(rendered.length).toBeLessThanOrEqual(minimum);
        expect(pack.truncated).toBe(true);
        expect(listEntries(pack)).toBeLessThan(listEntries(untrimmedPack));
        if (markdown && testCase.duplicateProjection && !testCase.includeVerification) {
          // Markdown pressure reaches the read-first list (the only actionable surface here). In compact JSON the
          // truncation warning outweighs read-first savings for this graph, so there the pressure ends in an error.
          expect(pack.readFirstNodes.length).toBeLessThan(untrimmedPack.readFirstNodes.length);
        }
        const actionable = markdown ? actionableFromMarkdown(rendered) : actionableFromJson(rendered);
        for (const path of critical) expect(actionable.has(path), `${path} actionable in ${format}`).toBe(true);
        expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).not.toContain("critical_path_truncated");

        const short = attempt({ ...options, budget: minimum - 1 }, graph);
        expect("error" in short).toBe(true);
        expect((short as { error: Error }).error).toBeInstanceOf(GraphContextBudgetError);
      });
    }
  }
});

/**
 * Context path-term hygiene in full packs (general intent): function words and repeated words no longer add path
 * score, so they cannot create critical-path reservations; genuinely supported paths stay reserved and actionable.
 * Query seeds, start guidance and doc-section scoring are intentionally untouched by this hygiene.
 */
const HYGIENE_GOAL = "Where are the collapse rules for the layout, and which tests cover the collapse rules?";
const HYGIENE_GENUINE = ["src/layout/collapseRules.test.ts", "src/layout/collapseRules.ts"];
const HYGIENE_OPTIONS: GraphAgentContextPackOptions = { goal: HYGIENE_GOAL, intent: "general", includeVerification: true };

/** Frozen graph, no edges: two genuine paths, one matched only through repeated words, one only through function words. */
function hygieneGraph(): UnifiedCodeGraph {
  const nodes: UnifiedCodeGraphNode[] = [
    { id: "file:collapse-rules", kind: "code_file", label: "collapseRules.ts", path: "src/layout/collapseRules.ts" },
    { id: "file:collapse-rules-test", kind: "code_file", label: "collapseRules.test.ts", path: "src/layout/collapseRules.test.ts" },
    { id: "file:rules-collapse", kind: "code_file", label: "rulesCollapse.ts", path: "src/misc/rulesCollapse.ts" },
    { id: "file:theme-store", kind: "code_file", label: "themeStore.ts", path: "packages/shared/src/themeStore.ts" },
  ];
  for (let index = 0; index < 8; index += 1) {
    nodes.push({ id: `file:filler${index}`, kind: "code_file", label: `filler${index}.ts`, path: `src/core/filler${index}.ts` });
    nodes.push({ id: `sym:filler${index}`, kind: "symbol", label: `computeFiller${index}`, path: `src/core/filler${index}.ts` });
  }
  return deepFreeze({
    schemaVersion: "1", workspaceRoot: "/workspace", generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"], nodes, edges: [], diagnostics: [],
  });
}

/** Frozen three-file graph: collapseRules.ts matches the control goal; paletteTheme.ts only through the function word "the"; engine.ts only as start guidance. */
function controlGraph(extraNodes: UnifiedCodeGraphNode[] = []): UnifiedCodeGraph {
  return deepFreeze({
    schemaVersion: "1", workspaceRoot: "/workspace", generatedAt: "2026-01-01T00:00:00.000Z", activeScannerIds: ["typescript"],
    nodes: [
      { id: "file:collapse-rules", kind: "code_file", label: "collapseRules.ts", path: "src/layout/collapseRules.ts" },
      { id: "file:palette-theme", kind: "code_file", label: "paletteTheme.ts", path: "src/style/paletteTheme.ts" },
      { id: "file:engine", kind: "code_file", label: "engine.ts", path: "src/core/engine.ts" },
      ...extraNodes,
    ],
    edges: [], diagnostics: [],
  });
}

describe("context path-term hygiene in full packs (general intent)", () => {
  it("drops reservations created only by function words or repeated words and keeps genuine critical paths", () => {
    const outcome = attempt({ ...HYGIENE_OPTIONS, budget: 1_000_000 }, hygieneGraph());
    expect("pack" in outcome).toBe(true);
    const pack = (outcome as { pack: GraphAgentContextPack }).pack;
    console.info(`[path-term hygiene] reserved=${JSON.stringify(pack.reservedCriticalPaths)} `
      + `likelyFiles=${JSON.stringify(pack.taskVerification?.likelyFiles)} likelyTests=${JSON.stringify(pack.taskVerification?.likelyTests)}`);
    expect([...(pack.reservedCriticalPaths ?? [])].sort()).toEqual(HYGIENE_GENUINE);
    expect(pack.taskVerification?.likelyFiles[0]).toBe("src/layout/collapseRules.ts");
    expect(pack.taskVerification?.likelyFiles).not.toContain("src/layout/collapseRules.test.ts");
    expect(pack.taskVerification?.likelyTests[0]).toBe("src/layout/collapseRules.test.ts");
  });

  for (const markdown of [false, true]) {
    const format = markdown ? "Markdown" : "compact JSON";
    it(`keeps every genuine reservation actionable at the strict boundary and fails one short (${format})`, () => {
      const graph = hygieneGraph();
      const options: GraphAgentContextPackOptions = { ...HYGIENE_OPTIONS, ...(markdown ? MARKDOWN_OPTIONS : {}) };
      const untrimmed = attempt({ ...options, budget: 1_000_000 }, graph);
      expect("pack" in untrimmed).toBe(true);
      const untrimmedPack = (untrimmed as { pack: GraphAgentContextPack }).pack;
      expect([...(untrimmedPack.reservedCriticalPaths ?? [])].sort()).toEqual(HYGIENE_GENUINE);

      const minimum = strictBoundary(options, graph);
      const fits = attempt({ ...options, budget: minimum }, graph);
      expect("pack" in fits).toBe(true);
      const pack = (fits as { pack: GraphAgentContextPack }).pack;
      const rendered = markdown ? renderGraphAgentContextMarkdown(pack) : JSON.stringify(pack);
      expect(rendered.length).toBeLessThanOrEqual(minimum);
      expect(pack.truncated).toBe(true);
      expect(listEntries(pack)).toBeLessThan(listEntries(untrimmedPack));
      const actionable = markdown ? actionableFromMarkdown(rendered) : actionableFromJson(rendered);
      for (const path of HYGIENE_GENUINE) expect(actionable.has(path), `${path} actionable in ${format}`).toBe(true);
      expect((pack.coverageWarnings ?? []).map((warning) => warning.code)).not.toContain("critical_path_truncated");

      const short = attempt({ ...options, budget: minimum - 1 }, graph);
      expect("error" in short).toBe(true);
      expect((short as { error: Error }).error).toBeInstanceOf(GraphContextBudgetError);
    });
  }

  it("keeps general-intent pre-trim read-first IDs to the context seeds: no guidance-only entry and no function-word match (large-budget control)", () => {
    const outcome = attempt(
      { goal: "Where are the collapse rules?", intent: "general", includeVerification: true, budget: 1_000_000 },
      controlGraph()
    );
    expect("pack" in outcome).toBe(true);
    const pack = (outcome as { pack: GraphAgentContextPack }).pack;
    console.info(`[path-term hygiene control] readFirst=${JSON.stringify(pack.readFirstNodes.map((node) => node.id))} `
      + `queryIntent=${JSON.stringify(pack.queryIntent)}`);
    // Context seed terms drop function words, so "the" no longer matches paletteTheme (that weak seed is superseded), and
    // engine.ts is start guidance only, which a goal with seeds does not add. Seed kinds/counts follow the new seed set.
    expect(pack.readFirstNodes.map((node) => node.id)).toEqual(["file:collapse-rules"]);
    expect(pack.readFirstNodes.map((node) => node.id)).not.toContain("file:palette-theme");
    expect(pack.readFirstNodes.map((node) => node.id)).not.toContain("file:engine");
    expect(pack.queryIntent).toMatchObject({
      requestedMode: "code", effectiveMode: "code", topResultKinds: ["code_file"], codeResultCount: 1,
    });
    expect(pack.truncatedPaths).toBeUndefined();
  });

  it("keeps raw goal tokens for doc-section selection (path-term hygiene applies to path scoring only)", () => {
    const graph = controlGraph([{ id: "docsec:palette-notes", kind: "doc_section", label: "Notes on the palette", path: "docs/notes.md" }]);
    const outcome = attempt({ goal: "Where are the collapse rules?", intent: "general", includeVerification: true, budget: 1_000_000 }, graph);
    expect("pack" in outcome).toBe(true);
    expect((outcome as { pack: GraphAgentContextPack }).pack.relevantDocs.map((doc) => doc.path)).toContain("docs/notes.md");
  });

  it("builds JSON and Markdown packs for function-word-only goals without throwing or reserving paths", () => {
    for (const markdown of [false, true]) {
      const outcome = attempt(
        { goal: "What is it about?", intent: "general", includeVerification: true, budget: 1_000_000, ...(markdown ? MARKDOWN_OPTIONS : {}) },
        hygieneGraph()
      );
      expect("pack" in outcome, markdown ? "Markdown" : "compact JSON").toBe(true);
      expect((outcome as { pack: GraphAgentContextPack }).pack.reservedCriticalPaths ?? []).toEqual([]);
    }
  });
});

describe("workspace diagnostics are trimmed before task content", () => {
  const NOISY_OPTIONS: GraphAgentContextPackOptions = {
    contextNoiseDiagnostics: {
      trackedGeneratedPaths: Array.from({ length: 20 }, (_, index) => `build/generated/output-${index}.js`),
    },
  };
  const manyScannersGraph = (): UnifiedCodeGraph => ({
    ...bigGraph(),
    activeScannerIds: ["typescript", "dotnet", "python", "go", "rust", "terraform", "java"],
  });

  it("omits noise items and support-matrix rows, with counts, instead of failing or dropping read-first nodes", () => {
    const untrimmed = attempt({ ...NOISY_OPTIONS, budget: 1_000_000 }, manyScannersGraph());
    const full = (untrimmed as { pack: GraphAgentContextPack }).pack;
    expect(full.contextNoise.noiseItems.length).toBeGreaterThanOrEqual(20);
    expect(full.supportMatrix).toHaveLength(7);
    expect(full.contextNoise.itemsOmittedByBudget).toBeUndefined();
    expect(full.supportMatrixOmittedByBudget).toBeUndefined();

    // Enough room for all task content once the diagnostics are gone: only diagnostics may be trimmed.
    const diagnosticsSize = JSON.stringify(full.contextNoise.noiseItems).length + JSON.stringify(full.supportMatrix.slice(1)).length;
    const budget = full.estimatedSize - Math.floor(diagnosticsSize / 2);
    const outcome = attempt({ ...NOISY_OPTIONS, budget }, manyScannersGraph());
    expect("pack" in outcome).toBe(true);
    const pack = (outcome as { pack: GraphAgentContextPack }).pack;
    expect(JSON.stringify(pack).length).toBeLessThanOrEqual(budget);
    expect(pack.truncated).toBe(true);
    expect(pack.contextNoise.score).toBe(full.contextNoise.score);
    expect(pack.contextNoise.recommendations).toEqual(full.contextNoise.recommendations);
    expect(pack.contextNoise.noiseItems.length + (pack.contextNoise.itemsOmittedByBudget ?? 0)).toBe(full.contextNoise.noiseItems.length);
    expect(pack.supportMatrix.length + (pack.supportMatrixOmittedByBudget ?? 0)).toBe(7);
    expect(pack.supportMatrix.length).toBeGreaterThanOrEqual(1);
    expect(pack.contextNoise.itemsOmittedByBudget ?? 0).toBeGreaterThan(0);
    expect(pack.readFirstNodes).toEqual(full.readFirstNodes);
    expect(pack.relevantDocs).toEqual(full.relevantDocs);
    expect(pack.taskVerification?.likelyFiles).toEqual(full.taskVerification?.likelyFiles);
    expect(pack.truncatedPaths ?? []).toEqual([]);
  });

  it("reports the full noise item count in Markdown when items were omitted", () => {
    const outcome = attempt({ ...NOISY_OPTIONS, ...MARKDOWN_OPTIONS, budget: boundary({ ...NOISY_OPTIONS, ...MARKDOWN_OPTIONS }, manyScannersGraph()) }, manyScannersGraph());
    const pack = (outcome as { pack: GraphAgentContextPack }).pack;
    const omitted = pack.contextNoise.itemsOmittedByBudget ?? 0;
    expect(omitted).toBeGreaterThan(0);
    expect(renderGraphAgentContextMarkdown(pack)).toContain(
      `- Noise items: ${pack.contextNoise.noiseItems.length + omitted} (${omitted} omitted for the context budget)`
    );
  });

  it.each([
    { format: "JSON", options: {}, render: JSON.stringify },
    { format: "Markdown", options: MARKDOWN_OPTIONS, render: renderGraphAgentContextMarkdown },
  ])("keeps the scanner with the most indexed files when trimming $format", ({ options, render }) => {
    const graph = manyScannersGraph();
    graph.nodes = graph.nodes.map((node) => ({
      ...node,
      scannerId: node.kind === "symbol" ? "typescript" : "java",
    }));
    const full = buildGraphAgentContextPack(graph, { goal: GOAL, budget: 1_000_000, ...options });
    expect(full.supportMatrix.map((row) => row.scannerId)).toEqual(graph.activeScannerIds);
    expect(full.supportMatrix.every((row) => !("indexedFileCount" in row))).toBe(true);
    const budget = boundary(options, graph);
    const pack = buildGraphAgentContextPack(graph, { goal: GOAL, includeVerification: true, budget, ...options });
    expect(pack.supportMatrix.map((row) => row.scannerId)).toEqual(["java"]);
    expect(pack.supportMatrixOmittedByBudget).toBe(graph.activeScannerIds.length - 1);
    expect(render(pack).length).toBeLessThanOrEqual(budget);
  });

  it.each([false, true])("breaks support-row ties in original order (indexed files: %s)", (hasFiles) => {
    const graph = manyScannersGraph();
    if (hasFiles) {
      graph.nodes[0] = { ...graph.nodes[0]!, scannerId: "csharp" };
      graph.nodes[2] = { ...graph.nodes[2]!, scannerId: "java" };
    }
    const budget = boundary({}, graph);
    const pack = buildGraphAgentContextPack(graph, { goal: GOAL, includeVerification: true, budget });
    expect(pack.supportMatrix.map((row) => row.scannerId)).toEqual([hasFiles ? "dotnet" : "typescript"]);
    expect(pack.supportMatrixOmittedByBudget).toBe(graph.activeScannerIds.length - 1);
    expect(JSON.stringify(pack).length).toBeLessThanOrEqual(budget);
  });
});
