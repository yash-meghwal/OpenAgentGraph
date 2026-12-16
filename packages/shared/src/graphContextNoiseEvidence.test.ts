import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph } from "./codeGraph.js";
import { evaluateContextNoise, type GraphContextNoiseSummary } from "./graphContextNoise.js";
import { buildHarnessImprovementProposals } from "./graphHarnessImprovementProposals.js";

/**
 * Generated-artifact noise must rest on evidence: a graph node (indexed) or Git's file list
 * (tracked). Wording, remediation and penalty follow that evidence; one path is charged once.
 */
function graphWith(paths: string[]): UnifiedCodeGraph {
  return {
    schemaVersion: "1",
    workspaceRoot: "/workspace",
    generatedAt: "2026-09-29T00:00:00.000Z",
    activeScannerIds: ["generic"],
    diagnostics: [],
    nodes: paths.map((entry, index) => ({
      id: `file:${index}`,
      kind: entry.endsWith(".md") ? "doc_file" : "code_file",
      label: entry,
      path: entry,
    })),
    edges: [],
  };
}

function generated(summary: GraphContextNoiseSummary) {
  return summary.noiseItems.filter((item) => item.kind === "generated_artifact");
}

const STOP_TRACKING = /stop tracking/i;
const EXCLUDE_FROM_SCAN = /exclude generated artifacts from the scan/i;

describe("generated-artifact noise follows its evidence", () => {
  it("warns about an indexed-only generated path as indexed and never advises to stop tracking", () => {
    const summary = evaluateContextNoise(graphWith(["README.md", "GRAPH_REPORT.md"]), {
      trackedGeneratedPaths: ["GRAPH_REPORT.md"],
      gitTrackedGeneratedPaths: [],
    });
    const items = generated(summary);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: "GRAPH_REPORT.md", severity: "medium", evidence: ["indexed"] });
    expect(items[0]!.detail).toMatch(/indexed in the graph/i);
    expect(items[0]!.detail).not.toMatch(/tracked/i);
    expect(summary.recommendations.join("\n")).not.toMatch(STOP_TRACKING);
    expect(summary.recommendations.some((line) => EXCLUDE_FROM_SCAN.test(line))).toBe(true);
    expect(summary.score).toBe(90);
  });

  it("warns about a Git-tracked generated path the graph excludes as tracked, not indexed", () => {
    const summary = evaluateContextNoise(graphWith(["README.md"]), {
      trackedGeneratedPaths: ["GRAPH_REPORT.md"],
      gitTrackedGeneratedPaths: ["GRAPH_REPORT.md"],
    });
    const items = generated(summary);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: "GRAPH_REPORT.md", severity: "medium", evidence: ["git_tracked"] });
    expect(items[0]!.detail).toMatch(/tracked by Git/i);
    expect(items[0]!.detail).toMatch(/not indexed/i);
    expect(summary.recommendations.some((line) => STOP_TRACKING.test(line))).toBe(true);
    expect(summary.recommendations.some((line) => EXCLUDE_FROM_SCAN.test(line))).toBe(false);
    expect(summary.score).toBe(90);
  });

  it("charges one path once when Git and the graph both report it", () => {
    const summary = evaluateContextNoise(graphWith(["README.md", "GRAPH_REPORT.md"]), {
      trackedGeneratedPaths: ["GRAPH_REPORT.md", "./GRAPH_REPORT.md"],
      gitTrackedGeneratedPaths: ["GRAPH_REPORT.md"],
    });
    const items = generated(summary);
    expect(items).toHaveLength(1);
    expect(items[0]!.evidence).toEqual(["indexed", "git_tracked"]);
    expect(items[0]!.detail).toMatch(/tracked by Git and indexed in the graph/i);
    expect(summary.score).toBe(90);
    expect(summary.recommendations.some((line) => STOP_TRACKING.test(line))).toBe(true);
    expect(summary.recommendations.some((line) => EXCLUDE_FROM_SCAN.test(line))).toBe(true);
  });

  it("does not charge a listed path that is neither Git-tracked nor indexed once Git evidence is supplied", () => {
    const summary = evaluateContextNoise(graphWith(["README.md"]), {
      trackedGeneratedPaths: ["GRAPH_REPORT.md", ".oag/graph.json"],
      gitTrackedGeneratedPaths: [],
    });
    expect(generated(summary)).toEqual([]);
    expect(summary.recommendations.join("\n")).not.toMatch(STOP_TRACKING);
    expect(summary.score).toBe(100);
  });

  it("keeps high severity for an indexed .oag artifact", () => {
    const summary = evaluateContextNoise(graphWith([".oag/graph.json"]));
    const items = generated(summary);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: ".oag/graph.json", severity: "high", evidence: ["indexed"] });
    expect(summary.score).toBe(82);
  });

  it("keeps the legacy wording for callers that supply only a tracked-or-indexed list", () => {
    const summary = evaluateContextNoise(graphWith(["README.md"]), { trackedGeneratedPaths: ["build/output.js"] });
    const items = generated(summary);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      path: "build/output.js",
      detail: "Tracked or indexed generated artifact likely to pollute agent context.",
      evidence: ["reported"],
    });
    expect(summary.recommendations).toContain("Stop tracking generated artifacts; add dist/build/coverage/.oag to .gitignore.");
    expect(summary.score).toBe(90);
  });
});

describe("harness improvement proposals follow generated-artifact evidence", () => {
  const workspaceRoot = "/workspace";

  function proposalFor(summary: GraphContextNoiseSummary) {
    const result = buildHarnessImprovementProposals({ workspaceRoot, contextNoise: summary });
    return result.proposals.find((proposal) => proposal.id === "generated_artifact_GRAPH_REPORT.md");
  }

  it("does not advise to stop tracking an indexed-only artifact", () => {
    const proposal = proposalFor(evaluateContextNoise(graphWith(["GRAPH_REPORT.md"]), {
      trackedGeneratedPaths: ["GRAPH_REPORT.md"],
      gitTrackedGeneratedPaths: [],
    }));
    expect(proposal?.category).toBe("missing_generated_artifact_ignore");
    expect(proposal?.suggestedEdit).not.toMatch(STOP_TRACKING);
    expect(proposal?.suggestedEdit).toMatch(EXCLUDE_FROM_SCAN);
    expect(proposal?.evidence).toContain("Indexed path: GRAPH_REPORT.md");
    expect(proposal?.evidence.some((line) => /Git-tracked path/.test(line))).toBe(false);
  });

  it("advises to stop tracking a Git-tracked artifact without calling it indexed", () => {
    const proposal = proposalFor(evaluateContextNoise(graphWith(["README.md"]), {
      trackedGeneratedPaths: ["GRAPH_REPORT.md"],
      gitTrackedGeneratedPaths: ["GRAPH_REPORT.md"],
    }));
    expect(proposal?.suggestedEdit).toMatch(STOP_TRACKING);
    expect(proposal?.evidence).toContain("Git-tracked path: GRAPH_REPORT.md");
    expect(proposal?.evidence.some((line) => /^Indexed path/.test(line))).toBe(false);
  });
});
