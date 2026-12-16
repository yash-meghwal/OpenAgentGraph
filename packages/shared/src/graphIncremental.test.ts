import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph } from "./codeGraph.js";
import {
  buildGraphInputCoverage,
  collectDependencyNeighborhoodPaths,
  diffFileFingerprints,
  mergeUnifiedGraphUpdate,
  planGraphIncrementalUpdate,
  removeUnifiedGraphPaths,
} from "./graphIncremental.js";

/** Verified, complete evidence of no configuration inputs (these C# fixtures have no tsconfig). */
const COMPLETE_EMPTY_COVERAGE = buildGraphInputCoverage({ complete: true, configInputs: [] });

function makeGraph(): UnifiedCodeGraph {
  return {
    schemaVersion: "1",
    workspaceRoot: "/workspace",
    generatedAt: "2026-06-15T10:00:00.000Z",
    activeScannerIds: ["dotnet"],
    diagnostics: [],
    nodes: [
      { id: "workspace", kind: "workspace", label: "workspace" },
      { id: "file:old", kind: "code_file", label: "Services/Old.cs", path: "Services/Old.cs" },
      { id: "sym:old", kind: "symbol", label: "OldService (class)", path: "Services/Old.cs" },
      { id: "file:keep", kind: "code_file", label: "Services/Keep.cs", path: "Services/Keep.cs" },
    ],
    edges: [
      { id: "e1", sourceNodeId: "file:old", targetNodeId: "sym:old", kind: "declares", provenance: "extracted" },
    ],
  };
}

describe("graph incremental", () => {
  it("treats mtime-only changes as unchanged when content hash matches", () => {
    const diff = diffFileFingerprints(
      [{ path: "a.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash-a" }],
      [{ path: "a.cs", sizeBytes: 1, mtimeMs: 99, contentHash: "hash-a" }]
    );
    expect(diff.changed).toEqual([]);
    expect(diff.unchanged).toEqual(["a.cs"]);
  });

  it("detects added, changed, and deleted fingerprints", () => {
    const diff = diffFileFingerprints(
      [{ path: "a.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash-a" }],
      [
        { path: "a.cs", sizeBytes: 2, mtimeMs: 2, contentHash: "hash-a2" },
        { path: "b.cs", sizeBytes: 3, mtimeMs: 3, contentHash: "hash-b" },
      ]
    );
    expect(diff.changed).toEqual(["a.cs"]);
    expect(diff.added).toEqual(["b.cs"]);
    expect(diff.deleted).toEqual([]);
  });

  it("falls back to full scan when manifest tool version changes", () => {
    const plan = planGraphIncrementalUpdate({
      cachedGraph: makeGraph(),
      manifest: {
        schemaVersion: "1",
        graphSchemaVersion: "1",
        incrementalToolVersion: "old",
        workspaceRoot: "/workspace",
        generatedAt: "2026-06-15T10:00:00.000Z",
        primaryType: "csharp-solution",
        activeScannerIds: ["dotnet"],
        ignoreRuleFingerprint: "abc",
        files: [{ path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash" }],
      },
      currentFingerprints: [{ path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash" }],
      kernelProfile: {
        schemaVersion: "1",
        root: "/workspace",
        effectiveRoots: ["."],
        primaryType: "csharp-solution",
        secondaryTypes: [],
        typeSignals: [],
        sourceRoots: ["."],
        markerPaths: [],
        activeScannerIds: ["dotnet"],
        ignoreRules: [],
        sourceExtensionCounts: { ".cs": 1 },
        skippedCountsByReason: {},
        warnings: [],
      },
      incrementalToolVersion: "new",
      ignoreRuleFingerprint: "abc",
    });
    expect(plan.mode).toBe("full");
  });

  it("expands incremental scan paths to dependency neighbors", () => {
    const graph = {
      ...makeGraph(),
      nodes: [
        ...makeGraph().nodes,
        { id: "file:consumer", kind: "code_file" as const, label: "Services/Consumer.cs", path: "Services/Consumer.cs" },
        { id: "sym:consumer", kind: "symbol" as const, label: "Consumer (class)", path: "Services/Consumer.cs" },
      ],
      edges: [
        ...makeGraph().edges,
        { id: "e2", sourceNodeId: "sym:consumer", targetNodeId: "sym:old", kind: "references", provenance: "inferred" as const },
      ],
    };

    const neighbors = collectDependencyNeighborhoodPaths(graph, ["Services/Old.cs"]);
    expect(neighbors).toEqual(["Services/Consumer.cs"]);

    const plan = planGraphIncrementalUpdate({
      cachedGraph: graph,
      manifest: {
        schemaVersion: "1",
        graphSchemaVersion: "1",
        incrementalToolVersion: "tool",
        workspaceRoot: "/workspace",
        generatedAt: "2026-06-15T10:00:00.000Z",
        primaryType: "csharp-solution",
        activeScannerIds: ["dotnet"],
        ignoreRuleFingerprint: "abc",
        scanPolicyFingerprint: "policy-fp",
        scanPolicySchemaVersion: "1.0",
        files: [
          { path: "Services/A.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "a" },
          { path: "Services/B.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "b" },
          { path: "Services/C.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "c" },
          { path: "Services/Consumer.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "consumer" },
          { path: "Services/D.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "d" },
          { path: "Services/E.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "e" },
          { path: "Services/F.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "f" },
          { path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "keep" },
          { path: "Services/Old.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "old" },
        ],
        inputCoverage: COMPLETE_EMPTY_COVERAGE,
      },
      currentFingerprints: [
        { path: "Services/A.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "a" },
        { path: "Services/B.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "b" },
        { path: "Services/C.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "c" },
        { path: "Services/Consumer.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "consumer" },
        { path: "Services/D.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "d" },
        { path: "Services/E.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "e" },
        { path: "Services/F.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "f" },
        { path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "keep" },
        { path: "Services/Old.cs", sizeBytes: 2, mtimeMs: 2, contentHash: "old2" },
      ],
      kernelProfile: {
        schemaVersion: "1",
        root: "/workspace",
        effectiveRoots: ["."],
        primaryType: "csharp-solution",
        secondaryTypes: [],
        typeSignals: [],
        sourceRoots: ["."],
        markerPaths: [],
        activeScannerIds: ["dotnet"],
        ignoreRules: [],
        sourceExtensionCounts: { ".cs": 3 },
        skippedCountsByReason: {},
        warnings: [],
      },
      incrementalToolVersion: "tool",
      ignoreRuleFingerprint: "abc",
      scanPolicyFingerprint: "policy-fp",
      scanPolicySchemaVersion: "1.0",
      currentInputCoverage: COMPLETE_EMPTY_COVERAGE,
    });

    expect(plan.mode).toBe("incremental");
    expect(plan.scanPaths).toEqual(["Services/Consumer.cs", "Services/Old.cs"]);
    expect(plan.neighborPaths).toEqual(["Services/Consumer.cs"]);
  });

  it("forces full rescan when legacy manifest lacks scan policy fingerprint", () => {
    const plan = planGraphIncrementalUpdate({
      cachedGraph: makeGraph(),
      manifest: {
        schemaVersion: "1",
        graphSchemaVersion: "1",
        incrementalToolVersion: "tool",
        workspaceRoot: "/workspace",
        generatedAt: "2026-06-15T10:00:00.000Z",
        primaryType: "csharp-solution",
        activeScannerIds: ["dotnet"],
        ignoreRuleFingerprint: "abc",
        files: [{ path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash" }],
      },
      currentFingerprints: [{ path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash" }],
      kernelProfile: {
        schemaVersion: "1",
        root: "/workspace",
        effectiveRoots: ["."],
        primaryType: "csharp-solution",
        secondaryTypes: [],
        typeSignals: [],
        sourceRoots: ["."],
        markerPaths: [],
        activeScannerIds: ["dotnet"],
        ignoreRules: [],
        sourceExtensionCounts: { ".cs": 1 },
        skippedCountsByReason: {},
        warnings: [],
      },
      incrementalToolVersion: "tool",
      ignoreRuleFingerprint: "abc",
      scanPolicyFingerprint: "policy-fp",
      scanPolicySchemaVersion: "1.0",
    });
    expect(plan.mode).toBe("full");
    expect(plan.reasons.some((r) => /scan policy fingerprint/i.test(r))).toBe(true);
  });

  it("forces full rescan when scan policy fingerprint mismatches", () => {
    const plan = planGraphIncrementalUpdate({
      cachedGraph: makeGraph(),
      manifest: {
        schemaVersion: "1",
        graphSchemaVersion: "1",
        incrementalToolVersion: "tool",
        workspaceRoot: "/workspace",
        generatedAt: "2026-06-15T10:00:00.000Z",
        primaryType: "csharp-solution",
        activeScannerIds: ["dotnet"],
        ignoreRuleFingerprint: "abc",
        scanPolicyFingerprint: "old-policy",
        scanPolicySchemaVersion: "1.0",
        files: [{ path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash" }],
      },
      currentFingerprints: [{ path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "hash" }],
      kernelProfile: {
        schemaVersion: "1",
        root: "/workspace",
        effectiveRoots: ["."],
        primaryType: "csharp-solution",
        secondaryTypes: [],
        typeSignals: [],
        sourceRoots: ["."],
        markerPaths: [],
        activeScannerIds: ["dotnet"],
        ignoreRules: [],
        sourceExtensionCounts: { ".cs": 1 },
        skippedCountsByReason: {},
        warnings: [],
      },
      incrementalToolVersion: "tool",
      ignoreRuleFingerprint: "abc",
      scanPolicyFingerprint: "new-policy",
      scanPolicySchemaVersion: "1.0",
    });
    expect(plan.mode).toBe("full");
    expect(plan.reasons.some((r) => /fingerprint changed/i.test(r))).toBe(true);
  });

  it("allows noop when fingerprints match and files unchanged", () => {
    const plan = planGraphIncrementalUpdate({
      cachedGraph: makeGraph(),
      manifest: {
        schemaVersion: "1",
        graphSchemaVersion: "1",
        incrementalToolVersion: "tool",
        workspaceRoot: "/workspace",
        generatedAt: "2026-06-15T10:00:00.000Z",
        primaryType: "csharp-solution",
        activeScannerIds: ["dotnet"],
        ignoreRuleFingerprint: "abc",
        scanPolicyFingerprint: "policy-fp",
        scanPolicySchemaVersion: "1.0",
        files: [
          { path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "keep" },
          { path: "Services/Old.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "old" },
        ],
        inputCoverage: COMPLETE_EMPTY_COVERAGE,
      },
      currentFingerprints: [
        { path: "Services/Keep.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "keep" },
        { path: "Services/Old.cs", sizeBytes: 1, mtimeMs: 1, contentHash: "old" },
      ],
      kernelProfile: {
        schemaVersion: "1",
        root: "/workspace",
        effectiveRoots: ["."],
        primaryType: "csharp-solution",
        secondaryTypes: [],
        typeSignals: [],
        sourceRoots: ["."],
        markerPaths: [],
        activeScannerIds: ["dotnet"],
        ignoreRules: [],
        sourceExtensionCounts: { ".cs": 2 },
        skippedCountsByReason: {},
        warnings: [],
      },
      incrementalToolVersion: "tool",
      ignoreRuleFingerprint: "abc",
      scanPolicyFingerprint: "policy-fp",
      scanPolicySchemaVersion: "1.0",
      currentInputCoverage: COMPLETE_EMPTY_COVERAGE,
    });
    expect(plan.mode).toBe("noop");
  });

  it("removes deleted paths and merges partial graph updates", () => {
    const stripped = removeUnifiedGraphPaths(makeGraph(), ["Services/Old.cs"]);
    expect(stripped.nodes.some((node) => node.id === "file:old")).toBe(false);
    expect(stripped.nodes.some((node) => node.id === "file:keep")).toBe(true);

    const merged = mergeUnifiedGraphUpdate({
      base: stripped,
      partial: {
        ...makeGraph(),
        generatedAt: "2026-06-15T11:00:00.000Z",
        nodes: [
          { id: "file:new", kind: "code_file", label: "Services/New.cs", path: "Services/New.cs" },
          { id: "sym:new", kind: "symbol", label: "NewService (class)", path: "Services/New.cs" },
        ],
        edges: [],
      },
      removedPaths: [],
      generatedAt: "2026-06-15T11:00:00.000Z",
      diagnostics: ["Partial update."],
    });
    expect(merged.nodes.some((node) => node.path === "Services/New.cs")).toBe(true);
    expect(merged.nodes.some((node) => node.path === "Services/Old.cs")).toBe(false);
  });
});

/**
 * Temporary JS/TS guard: the partial rescan cannot reproduce JS/TS import resolution, so any non-noop change in a
 * workspace whose previous OR current inputs include JS/TS must take the full-scan path. Pure planner cases.
 */
describe("JS/TS semantic partial-update guard", () => {
  const GUARD_REASON = /semantic partial-update parity .*not implemented/i;
  const fp = (path: string, contentHash = `h:${path}`) => ({ path, sizeBytes: 1, mtimeMs: 1, contentHash });
  const pyFiles = Array.from({ length: 9 }, (_, index) => `app/module${index}.py`);

  function planFor(previous: string[], current: Array<ReturnType<typeof fp>>, overrides: { tool?: string } = {}) {
    return planGraphIncrementalUpdate({
      cachedGraph: makeGraph(),
      manifest: {
        schemaVersion: "1",
        graphSchemaVersion: "1",
        incrementalToolVersion: "tool",
        workspaceRoot: "/workspace",
        generatedAt: "2026-06-15T10:00:00.000Z",
        primaryType: "mixed",
        activeScannerIds: ["generic"],
        ignoreRuleFingerprint: "abc",
        scanPolicyFingerprint: "policy-fp",
        scanPolicySchemaVersion: "1.0",
        files: previous.map((path) => fp(path)),
        inputCoverage: COMPLETE_EMPTY_COVERAGE,
      },
      currentFingerprints: current,
      kernelProfile: {
        schemaVersion: "1", root: "/workspace", effectiveRoots: ["."], primaryType: "mixed", secondaryTypes: [], typeSignals: [],
        sourceRoots: ["."], markerPaths: [], activeScannerIds: ["generic"], ignoreRules: [], sourceExtensionCounts: {},
        skippedCountsByReason: {}, warnings: [],
      },
      incrementalToolVersion: overrides.tool ?? "tool",
      ignoreRuleFingerprint: "abc",
      scanPolicyFingerprint: "policy-fp",
      scanPolicySchemaVersion: "1.0",
      currentInputCoverage: COMPLETE_EMPTY_COVERAGE,
    });
  }

  const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];
  const VARIANTS = [...EXTENSIONS, ...EXTENSIONS.map((ext) => ext.toUpperCase()), ".Ts", ".mJs", ".d.ts", ".D.MTS", ".d.cts"];
  for (const ext of VARIANTS) {
    it(`a non-JS edit in a workspace containing a ${ext} input is rescanned in full with accurate diff reporting`, () => {
      const previous = [...pyFiles, `src/entry${ext}`];
      const current = previous.map((path) => (path === "app/module0.py" ? fp(path, "edited") : fp(path)));
      const plan = planFor(previous, current);
      expect(plan.mode).toBe("full");
      expect(plan.reasons.some((reason) => GUARD_REASON.test(reason))).toBe(true);
      expect(plan.changed).toEqual(["app/module0.py"]);
      expect(plan.added).toEqual([]);
      expect(plan.deleted).toEqual([]);
      expect(plan.unchanged).toEqual([...previous].filter((path) => path !== "app/module0.py").sort());
      expect(plan.scanPaths).toEqual([]);
    });
  }

  it("adding the first JS/TS file (e.g. one that resolves a previously unresolved import) is rescanned in full", () => {
    const current = [...pyFiles, "app/extra.py"].map((path) => fp(path)).concat([fp("src/resolves.ts")]);
    const plan = planFor([...pyFiles, "app/extra.py"], current);
    expect(plan.mode).toBe("full");
    expect(plan.reasons.some((reason) => GUARD_REASON.test(reason))).toBe(true);
    expect(plan.added).toEqual(["src/resolves.ts"]);
  });

  it("deleting the last JS/TS file is rescanned in full (the previous inventory still counts)", () => {
    const previous = [...pyFiles, "src/last.js"];
    const plan = planFor(previous, pyFiles.map((path) => fp(path)));
    expect(plan.mode).toBe("full");
    expect(plan.reasons.some((reason) => GUARD_REASON.test(reason))).toBe(true);
    expect(plan.deleted).toEqual(["src/last.js"]);
  });

  it("keeps noop for a truly unchanged current-version cache that contains JS/TS", () => {
    const previous = [...pyFiles, "src/entry.ts"];
    const plan = planFor(previous, previous.map((path) => fp(path)));
    expect(plan.mode).toBe("noop");
    expect(plan.reasons.some((reason) => GUARD_REASON.test(reason))).toBe(false);
  });

  it("an earlier full-scan reason still applies first (tool version change on an unchanged JS/TS workspace)", () => {
    const previous = [...pyFiles, "src/entry.ts"];
    const plan = planFor(previous, previous.map((path) => fp(path)), { tool: "tool-next" });
    expect(plan.mode).toBe("full");
    expect(plan.reasons.some((reason) => /tool version changed/i.test(reason))).toBe(true);
    expect(plan.reasons.some((reason) => GUARD_REASON.test(reason))).toBe(false);
  });

  it("control: a workspace with no JS/TS inputs keeps existing planner behavior (not a semantic-correctness claim)", () => {
    const previous = [...pyFiles, "app/extra.py"];
    const current = previous.map((path) => (path === "app/module3.py" ? fp(path, "edited") : fp(path)));
    const plan = planFor(previous, current);
    expect(plan.mode).toBe("incremental");
    expect(plan.reasons.some((reason) => GUARD_REASON.test(reason))).toBe(false);
    expect(plan.changed).toEqual(["app/module3.py"]);
    expect(plan.scanPaths).toContain("app/module3.py");
  });
});