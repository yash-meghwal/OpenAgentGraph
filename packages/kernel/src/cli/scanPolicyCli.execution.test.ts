/**
 * End-to-end CLI propagation: scorecard + learn actually scan/load with policy.
 * Filesystem-safe: temp workspaces/outputs only; asserts no cwd/undefined/ pollution.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  type UnifiedCodeGraph,
} from "@openagentgraph/shared";
import {
  createDefaultScanPolicy,
  fingerprintScanPolicy,
  SCAN_POLICY_SCHEMA_VERSION,
} from "../scanPolicy.js";
import { requireWorkspaceOption, normalizeWorkspaceCliPath } from "./graphWorkspace.js";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SB = path.join(repoRoot, "tests/fixtures/graph/fixture-sourcebrief-security");
const temps: string[] = [];

beforeEach(() => {
  // Ensure a prior polluted path is not left from this suite.
  expect(fs.existsSync(path.join(repoRoot, "undefined"))).toBe(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  expect(fs.existsSync(path.join(repoRoot, "undefined"))).toBe(false);
});

function mkTemp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function materializeSb() {
  const dest = mkTemp("oag-cli-e2e-sb-");
  fs.cpSync(SB, dest, { recursive: true });
  fs.cpSync(
    path.join(dest, "vendor-src", "dot-git-fixture"),
    path.join(dest, "vendor-src", ".git"),
    { recursive: true }
  );
  return dest;
}

function hasPath(nodes: Array<{ path?: string }>, needle: string) {
  return nodes.some((n) => (n.path ?? "").replace(/\\/g, "/").includes(needle));
}

describe("workspace path guards (undefined coercion)", () => {
  it("rejects literal undefined/null workspace tokens", () => {
    expect(() => normalizeWorkspaceCliPath("undefined")).toThrow(/coerced|Invalid workspace/i);
    expect(() => normalizeWorkspaceCliPath("null")).toThrow(/coerced|Invalid workspace/i);
    expect(() => requireWorkspaceOption("undefined")).toThrow(/coerced|Invalid workspace/i);
  });

  it("rejects missing workspace directory", () => {
    const missing = path.join(os.tmpdir(), `oag-missing-${Date.now()}`);
    expect(() => requireWorkspaceOption(missing)).toThrow(/does not exist/i);
  });

  it("graph:export rejects coerced undefined workspace before writing", async () => {
    const { runGraphExportCli } = await import("./graphExport.js");
    await expect(
      runGraphExportCli(["--workspace", "undefined", "--offline-only"])
    ).rejects.toThrow(/coerced|Invalid workspace|does not exist/i);
    expect(fs.existsSync(path.join(repoRoot, "undefined"))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), "undefined"))).toBe(false);
  });
});

describe("graph:learn policy reaches load/scan path", () => {
  it("rescans when legacy cache lacks policy metadata; graphFromCache=false", async () => {
    const workspace = materializeSb();
    const outDir = mkTemp("oag-learn-out-");
    const outFile = path.join(outDir, "LEARN.md");

    // Seed a legacy graph cache without policy fields (simulates dockerignore-era cache).
    const oag = path.join(workspace, ".oag");
    fs.mkdirSync(oag, { recursive: true });
    const legacyGraph: UnifiedCodeGraph = {
      schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      workspaceRoot: workspace,
      generatedAt: new Date().toISOString(),
      activeScannerIds: ["typescript"],
      diagnostics: ["legacy"],
      nodes: [{ id: "n1", kind: "code_file", label: "main.ts", path: "src/main.ts" }],
      edges: [],
    };
    fs.writeFileSync(path.join(oag, "graph.json"), JSON.stringify(legacyGraph));
    fs.writeFileSync(
      path.join(oag, "graph-manifest.json"),
      JSON.stringify({
        schemaVersion: "1",
        graphSchemaVersion: CODE_GRAPH_SCHEMA_VERSION,
        incrementalToolVersion: "legacy",
        workspaceRoot: workspace,
        generatedAt: legacyGraph.generatedAt,
        primaryType: "node",
        activeScannerIds: ["typescript"],
        ignoreRuleFingerprint: "legacy",
        files: [],
      })
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runGraphLearnCli } = await import("./graphLearn.js");
    const result = await runGraphLearnCli([
      "--workspace",
      workspace,
      "--output",
      outFile,
      "--json",
    ]);
    logSpy.mockRestore();

    expect(result.graphFromCache).toBe(false);
    expect(result.scanPolicyFingerprint).toBe(fingerprintScanPolicy(createDefaultScanPolicy()));
    expect(fs.existsSync(outFile)).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "undefined"))).toBe(false);
  });

  it("reuses matching-policy cache; graphFromCache=true", async () => {
    const workspace = materializeSb();
    const outFile = path.join(mkTemp("oag-learn-hit-"), "LEARN.md");
    const policy = createDefaultScanPolicy();
    // A cache hit needs matching policy and a current manifest of the inputs that produced the graph.
    const { scanResult } = await runOfflineKernelGraphExport(workspace, {
      scanPolicy: policy,
      writeHtml: false,
      writeWiki: false,
      writeReport: false,
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runGraphLearnCli } = await import("./graphLearn.js");
    const result = await runGraphLearnCli([
      "--workspace",
      workspace,
      "--output",
      outFile,
      "--json",
    ]);
    logSpy.mockRestore();

    expect(result.graphFromCache).toBe(true);
    expect(result.scanPolicyFingerprint).toBe(scanResult.scanPolicyFingerprint);
  });

  it("honors --include vendor-src/** on rescan (policy reaches scan path)", async () => {
    const workspace = materializeSb();
    const outFile = path.join(mkTemp("oag-learn-inc-"), "LEARN.md");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runGraphLearnCli } = await import("./graphLearn.js");
    const result = await runGraphLearnCli([
      "--workspace",
      workspace,
      "--output",
      outFile,
      "--json",
      "--refresh",
      "--include",
      "vendor-src/**",
    ]);
    logSpy.mockRestore();

    expect(result.graphFromCache).toBe(false);
    expect(result.scanPolicy?.includes?.[0]?.pattern).toBe("vendor-src/**");
    // Policy-applied rescan is reflected by a non-default fingerprint.
    expect(result.scanPolicyFingerprint).not.toBe(fingerprintScanPolicy(createDefaultScanPolicy()));
  });
});

describe("graph:scorecard policy reaches kernel scans", () => {
  it("agentic-sdlc applies workspace policy and reports scanPolicyAppliedTo=workspace", async () => {
    const workspace = materializeSb();
    const outFile = path.join(mkTemp("oag-sc-out-"), "score.md");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runGraphScorecardCli } = await import("./graphScorecard.js");
    const result = await runGraphScorecardCli([
      "--workspace",
      workspace,
      "--agentic-sdlc",
      "--json",
      "--output",
      outFile,
      "--ignore-sources",
      "gitignore,oagignore,dockerignore",
    ]);
    logSpy.mockRestore();

    expect(result.scanPolicyAppliedTo).toBe("workspace");
    expect(result.scanPolicy?.ignoreSources).toContain("dockerignore");
    expect(result.scanPolicyFingerprint).toBe(
      fingerprintScanPolicy(
        createDefaultScanPolicy({
          ignoreSources: ["gitignore", "oagignore", "dockerignore"],
        })
      )
    );
    expect(fs.existsSync(outFile)).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, "undefined"))).toBe(false);
  });
});
