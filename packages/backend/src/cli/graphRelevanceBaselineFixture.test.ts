import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  GRAPH_PATH_QUALITY_BENCHMARKS,
  GRAPH_QUERY_MODE_BENCHMARKS,
  GRAPH_QUERY_MODE_BASELINE_MIN_SUCCESS_RATE,
  type GraphWorkflowStageId,
} from "@openagentgraph/shared";
import {
  REPO_ROOT,
  ROSLYN_CSPROJ,
  ROSLYN_PROGRAM,
  createStagedHarness,
  disposeStagedHarness,
  fixtureRoot,
  resolveUsableDotnet,
  runIsolatedBaseline,
  type StagedHarness,
} from "./graphRelevanceBaselineFixture.harness.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const REPO_ROSLYN_DLL = path.join(
  REPO_ROOT,
  "packages",
  "backend",
  "scanner-tools",
  "roslyn-helper",
  "bin",
  "Release",
  "net8.0",
  "RoslynHelper.dll"
);
const REPO_ROSLYN_ASSETS = path.join(
  REPO_ROOT,
  "packages",
  "backend",
  "scanner-tools",
  "roslyn-helper",
  "obj",
  "project.assets.json"
);

const RELEVANCE_FIXTURES = [
  "fixture-csharp-media-player",
  "fixture-docs-mixed-code",
  "fixture-next-app",
] as const;

const CORE_WORKFLOW_STAGES: GraphWorkflowStageId[] = [
  "workspace_detection",
  "file_collection",
  "structural_indexing",
  "community_construction",
];

function sha256File(abs: string): string {
  const h = createHash("sha256");
  h.update(fs.readFileSync(abs));
  return h.digest("hex");
}

function fingerprintRepoRoslynHashes(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const abs of [REPO_ROSLYN_DLL, REPO_ROSLYN_ASSETS]) {
    out[abs] = fs.existsSync(abs) ? `${fs.statSync(abs).size}:${sha256File(abs)}` : "ABSENT";
  }
  return out;
}

function expectStagesPresent(stageIds: GraphWorkflowStageId[], expected: GraphWorkflowStageId[]) {
  for (const stage of expected) {
    expect(stageIds).toContain(stage);
  }
}

const parentPathBefore = process.env.Path ?? process.env.PATH ?? "";
const parentCwdBefore = process.cwd();
let repoFingerprintBefore: Record<string, string> = {};
let staged: StagedHarness | null = null;
let dotnetExe: string | null = null;

beforeAll(() => {
  repoFingerprintBefore = fingerprintRepoRoslynHashes();
  dotnetExe = resolveUsableDotnet();
  if (!dotnetExe) {
    throw new Error(
      "No usable dotnet SDK found via PATH or well-known install roots; roslyn_analysis cannot run."
    );
  }
  if (!fs.existsSync(ROSLYN_CSPROJ) || !fs.existsSync(ROSLYN_PROGRAM)) {
    throw new Error(`Tracked Roslyn helper inputs missing: ${ROSLYN_CSPROJ}`);
  }
  staged = createStagedHarness(dotnetExe);
  expect(process.env.Path ?? process.env.PATH ?? "").toBe(parentPathBefore);
  expect(process.cwd()).toBe(parentCwdBefore);
  expect(fingerprintRepoRoslynHashes()).toEqual(repoFingerprintBefore);
});

afterAll(() => {
  if (staged) {
    disposeStagedHarness(staged);
    staged = null;
  }
  expect(process.env.Path ?? process.env.PATH ?? "").toBe(parentPathBefore);
  expect(process.cwd()).toBe(parentCwdBefore);
  expect(fingerprintRepoRoslynHashes()).toEqual(repoFingerprintBefore);
});

describe("graph relevance baseline fixtures", () => {
  for (const fixture of RELEVANCE_FIXTURES) {
    it(`captures baseline measurements for ${fixture}`, async () => {
      if (!staged || !dotnetExe) throw new Error("staged Roslyn harness not initialized");
      const scan = await runIsolatedBaseline(staged, dotnetExe, fixtureRoot(fixture), fixture);
      expect(scan.baseline.version).toBeTruthy();
      const pathBenchmarks = GRAPH_PATH_QUALITY_BENCHMARKS.filter((entry) => entry.fixture === fixture);
      if (pathBenchmarks.length > 0) {
        expect(scan.baseline.pathQuality).toHaveLength(pathBenchmarks.length);
        for (const benchmark of pathBenchmarks) {
          const result = scan.baseline.pathQuality.find((entry) => entry.from === benchmark.from && entry.to === benchmark.to);
          expect(result).toBeDefined();
          expect(typeof result?.passed).toBe("boolean");
          expect(result?.metrics.endpointFidelityOk).toBe(true);
        }
      }
      const queryBenchmarks = GRAPH_QUERY_MODE_BENCHMARKS.filter((entry) => entry.fixture === fixture);
      expect(scan.baseline.queryMode).toHaveLength(queryBenchmarks.length);
      expect(scan.baseline.queryMode.every((entry) => entry.passed)).toBe(true);
      expect(scan.baseline.queryModePassRate).toBeGreaterThanOrEqual(GRAPH_QUERY_MODE_BASELINE_MIN_SUCCESS_RATE);
      expectStagesPresent(scan.stageIds, CORE_WORKFLOW_STAGES);
      expect(scan.totalMs).toBeGreaterThan(0);

      if (fixture === "fixture-csharp-media-player") {
        expectStagesPresent(scan.stageIds, ["ecosystem_augmentation", "roslyn_preparation", "roslyn_analysis"]);
        expect(scan.symbols.some((label) => /ObservableObject|IPlayerAdapter|AlphaHelperService/i.test(label))).toBe(true);
      }
      if (fixture === "fixture-docs-mixed-code") {
        expectStagesPresent(scan.stageIds, ["documentation_indexing", "typescript_semantic_analysis"]);
        expect(scan.paths.some((entry) => /architecture\.md|runbook\.md|controller\.ts/i.test(entry))).toBe(true);
      }
      if (fixture === "fixture-next-app") {
        expectStagesPresent(scan.stageIds, ["typescript_semantic_analysis"]);
        expect(scan.paths.some((entry) => /orders-controller|orders-service|orders-repository/i.test(entry))).toBe(true);
      }
      expect(process.env.Path ?? process.env.PATH ?? "").toBe(parentPathBefore);
      expect(process.cwd()).toBe(parentCwdBefore);
    });
  }

  it("records baseline pass rates that reflect non-zero quality on relevance fixtures", async () => {
    if (!staged || !dotnetExe) throw new Error("staged Roslyn harness not initialized");
    const results = [];
    for (const fixture of RELEVANCE_FIXTURES) {
      results.push(await runIsolatedBaseline(staged, dotnetExe, fixtureRoot(fixture), fixture));
    }
    const pathRates = results.map((entry) => entry.baseline.pathQualityPassRate);
    const queryRates = results.map((entry) => entry.baseline.queryModePassRate);
    expect(GRAPH_PATH_QUALITY_BENCHMARKS.length).toBeGreaterThan(0);
    expect(GRAPH_QUERY_MODE_BENCHMARKS.length).toBeGreaterThan(0);
    for (const result of results) {
      if (result.baseline.pathQuality.length > 0) {
        expect(result.baseline.pathQuality.every((entry) => typeof entry.passed === "boolean")).toBe(true);
        expect(result.baseline.pathQuality.every((entry) => entry.metrics.endpointFidelityOk)).toBe(true);
      }
      expect(result.baseline.queryModePassRate).toBeGreaterThanOrEqual(GRAPH_QUERY_MODE_BASELINE_MIN_SUCCESS_RATE);
    }
    expect(pathRates.some((rate) => rate > 0 && rate <= 1)).toBe(true);
    expect(queryRates.every((rate) => rate >= GRAPH_QUERY_MODE_BASELINE_MIN_SUCCESS_RATE)).toBe(true);
    expect(fingerprintRepoRoslynHashes()).toEqual(repoFingerprintBefore);
    expect(process.env.Path ?? process.env.PATH ?? "").toBe(parentPathBefore);
    expect(process.cwd()).toBe(parentCwdBefore);
  });

  it("does not require repo-local Roslyn DLL or project.assets.json", () => {
    expect(fs.existsSync(ROSLYN_CSPROJ)).toBe(true);
    expect(fs.existsSync(ROSLYN_PROGRAM)).toBe(true);
    expect(fingerprintRepoRoslynHashes()).toEqual(repoFingerprintBefore);
    if (staged) {
      expect(staged.candidateDll.startsWith(staged.root)).toBe(true);
      expect(staged.candidateDll.includes("project.assets.json")).toBe(false);
    }
  });
});
