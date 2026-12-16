import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, WorkspaceKernelProfile } from "./codeGraph.js";
import {
  buildGraphIncrementalManifest,
  buildGraphInputCoverage,
  GRAPH_INPUT_COVERAGE_SCHEMA_VERSION,
  planGraphIncrementalUpdate,
  validateGraphInputCoverage,
  type GraphIncrementalManifest,
  type GraphInputCoverage,
} from "./graphIncremental.js";

const graph: UnifiedCodeGraph = {
  schemaVersion: "1",
  workspaceRoot: "/workspace",
  generatedAt: "2026-09-29T00:00:00.000Z",
  activeScannerIds: ["typescript"],
  diagnostics: [],
  nodes: [{ id: "file:a", kind: "code_file", label: "src/a.ts", path: "src/a.ts" }],
  edges: [],
};
const profile: WorkspaceKernelProfile = {
  schemaVersion: "1",
  root: "/workspace",
  effectiveRoots: ["."],
  primaryType: "typescript-package",
  secondaryTypes: [],
  typeSignals: [],
  sourceRoots: ["."],
  markerPaths: [],
  activeScannerIds: ["typescript"],
  ignoreRules: [],
  sourceExtensionCounts: { ".ts": 1 },
  skippedCountsByReason: {},
  warnings: [],
};
const files = [{ path: "src/a.ts", sizeBytes: 1, mtimeMs: 1, contentHash: "a" }];
const baseInputs = [
  { path: "tsconfig.json", exists: true, contentHash: "t1" },
  { path: "config/aliases.json", exists: true, contentHash: "c1" },
  { path: "config/common", exists: false },
];

function coverage(overrides: Partial<Parameters<typeof buildGraphInputCoverage>[0]> = {}) {
  return buildGraphInputCoverage({ complete: true, configInputs: baseInputs, ...overrides });
}

function manifestWith(inputCoverage?: GraphInputCoverage): GraphIncrementalManifest {
  return buildGraphIncrementalManifest({
    graph,
    kernelProfile: profile,
    incrementalToolVersion: "tool",
    ignoreRuleFingerprint: "ignore",
    files,
    scanPolicyFingerprint: "policy",
    scanPolicySchemaVersion: "1.0",
    inputCoverage,
  });
}

function plan(manifest: GraphIncrementalManifest | Record<string, unknown>, currentInputCoverage?: GraphInputCoverage) {
  return planGraphIncrementalUpdate({
    cachedGraph: graph,
    manifest: manifest as GraphIncrementalManifest,
    currentFingerprints: files,
    kernelProfile: profile,
    incrementalToolVersion: "tool",
    ignoreRuleFingerprint: "ignore",
    scanPolicyFingerprint: "policy",
    scanPolicySchemaVersion: "1.0",
    currentInputCoverage,
  });
}

describe("graph input coverage record", () => {
  it("is deterministic, order-independent and survives a JSON round trip", () => {
    const forward = coverage();
    const reversed = coverage({ configInputs: [...baseInputs].reverse() });
    expect(forward).toEqual(reversed);
    expect(forward.schemaVersion).toBe(GRAPH_INPUT_COVERAGE_SCHEMA_VERSION);
    expect(forward.configInputs.map((record) => record.path)).toEqual(["config/aliases.json", "config/common", "tsconfig.json"]);
    expect(validateGraphInputCoverage(JSON.parse(JSON.stringify(forward)))).toEqual(forward);
  });

  it("rejects malformed or unsupported records", () => {
    const valid = JSON.parse(JSON.stringify(coverage())) as Record<string, any>;
    const variants: Array<Record<string, any>> = [
      { ...valid, schemaVersion: "oag.input-coverage/0" },
      { ...valid, complete: "true" },
      { ...valid, configInputs: "none" },
      { ...valid, configInputs: [{ path: "tsconfig.json", exists: "yes" }] },
      { ...valid, configInputs: [{ path: 7, exists: true, contentHash: "t1" }] },
      { ...valid, digest: "f".repeat(64) },
      { ...valid, unreadablePaths: [3] },
    ];
    for (const variant of variants) expect(validateGraphInputCoverage(variant)).toBeUndefined();
    expect(validateGraphInputCoverage(undefined)).toBeUndefined();
    expect(validateGraphInputCoverage(null)).toBeUndefined();
  });
});

describe("planner respects configuration-input coverage", () => {
  it("allows noop only for identical complete coverage and unchanged files", () => {
    expect(plan(manifestWith(coverage()), coverage()).mode).toBe("noop");
  });

  const configChanges: Array<[string, GraphInputCoverage]> = [
    ["changed content", coverage({ configInputs: baseInputs.map((r) => r.path === "config/aliases.json" ? { ...r, contentHash: "c2" } : r) })],
    ["added input", coverage({ configInputs: [...baseInputs, { path: "config/extra.json", exists: true, contentHash: "e1" }] })],
    ["removed input", coverage({ configInputs: baseInputs.filter((r) => r.path !== "config/aliases.json") })],
    ["absent probe now present", coverage({ configInputs: baseInputs.map((r) => r.path === "config/common" ? { path: r.path, exists: true, contentHash: "n1" } : r) })],
  ];
  for (const [label, current] of configChanges) {
    it(`forces a full rescan for a configuration ${label}, even with identical source files`, () => {
      const result = plan(manifestWith(coverage()), current);
      expect(result.mode).toBe("full");
      expect(result.reasons.join("\n")).toMatch(/configuration input/i);
      expect(result.added).toEqual([]);
      expect(result.changed).toEqual([]);
    });
  }

  it("never reuses cached relationships without verified, complete evidence on both sides", () => {
    const legacy = plan(manifestWith(undefined), coverage());
    expect(legacy.mode).toBe("full");
    expect(legacy.reasons.join("\n")).toMatch(/no input.coverage/i);

    const malformed = plan({ ...manifestWith(coverage()), inputCoverage: { ...coverage(), digest: "0".repeat(64) } }, coverage());
    expect(malformed.mode).toBe("full");
    expect(malformed.reasons.join("\n")).toMatch(/malformed or unsupported/i);

    const historical = plan(manifestWith(coverage({ complete: false, unreadablePaths: ["config/aliases.json"] })), coverage());
    expect(historical.mode).toBe("full");
    expect(historical.reasons.join("\n")).toMatch(/incomplete/i);

    const currentIncomplete = plan(manifestWith(coverage()), coverage({ complete: false, uncoveredInputs: [{ path: "../base.json", reason: "outside-workspace" }] }));
    expect(currentIncomplete.mode).toBe("full");
    expect(currentIncomplete.reasons.join("\n")).toMatch(/current input coverage is incomplete/i);

    const notSupplied = plan(manifestWith(coverage()), undefined);
    expect(notSupplied.mode).toBe("full");
    expect(notSupplied.reasons.join("\n")).toMatch(/not supplied/i);
  });

  it("keeps a forced refresh and earlier checks ahead of coverage", () => {
    const forced = planGraphIncrementalUpdate({
      cachedGraph: graph, manifest: manifestWith(coverage()), currentFingerprints: files, kernelProfile: profile,
      incrementalToolVersion: "tool", ignoreRuleFingerprint: "ignore", forceFull: true,
      scanPolicyFingerprint: "policy", scanPolicySchemaVersion: "1.0", currentInputCoverage: coverage(),
    });
    expect(forced.reasons).toEqual(["Forced full scan via --refresh."]);
    const tool = planGraphIncrementalUpdate({
      cachedGraph: graph, manifest: manifestWith(undefined), currentFingerprints: files, kernelProfile: profile,
      incrementalToolVersion: "other", ignoreRuleFingerprint: "ignore",
      scanPolicyFingerprint: "policy", scanPolicySchemaVersion: "1.0", currentInputCoverage: coverage(),
    });
    expect(tool.reasons).toEqual(["Scanner/kernel incremental tool version changed."]);
  });
});
