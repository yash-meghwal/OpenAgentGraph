/**
 * Integration characterization for fixture-sourcebrief-security.
 *
 * Asserts CURRENT defective product behavior (suite stays green).
 * Remediation targets are named per Phase 0 / Codex decisions.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTaskVerificationPlan,
  evaluateContextNoise,
} from "@openagentgraph/shared";
import { IgnoreEngine } from "../scanner/kernel/ignoreEngine.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { loadHarnessWorkspaceMetadata } from "./graphHarnessMetadata.js";

vi.setConfig({ testTimeout: 120_000 });

const FIXTURE_NAME = "fixture-sourcebrief-security";
const tempFixtureRoots: string[] = [];

function fixtureRoot() {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../..",
    "tests",
    "fixtures",
    "graph",
    FIXTURE_NAME
  );
}

/**
 * Materialize nested `.git` from inert `dot-git-fixture/` so the monorepo never
 * stores an embedded git repository (Codex Slice 1 constraint).
 */
function materializeFixtureWithNestedGit() {
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), "oag-sourcebrief-"));
  tempFixtureRoots.push(destination);
  fs.cpSync(fixtureRoot(), destination, { recursive: true });
  const nestedGit = path.join(destination, "vendor-src", ".git");
  const template = path.join(destination, "vendor-src", "dot-git-fixture");
  fs.cpSync(template, nestedGit, { recursive: true });
  return destination;
}

function indexedPaths(scan: Awaited<ReturnType<typeof runKernelWorkspaceScan>>) {
  return [
    ...new Set(
      scan.unifiedGraph.nodes
        .map((node) => node.path)
        .filter((value): value is string => Boolean(value))
        .map((value) => value.replace(/\\/g, "/"))
    ),
  ];
}

describe("fixture-sourcebrief-security characterization (backend)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempFixtureRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fixture contains required Electron, Python, C, ignore, nested-repo, and workflow surfaces", () => {
    const root = fixtureRoot();
    const required = [
      "src/main.ts",
      "src/fileCapabilities.ts",
      "src/securityPolicy.ts",
      "src/preload.cjs",
      "tests/fileCapabilities.security.test.ts",
      "python/backend.py",
      "native/src/core.c",
      "native/include/core.h",
      "docs/security-overview.md",
      "reports/last-scan.json",
      "samples/sample-policy.ts",
      "vendor-src/lib/nested.ts",
      "vendor-src/dot-git-fixture/HEAD",
      ".github/workflows/ci.yml",
      "PLAN-STALE-SECURITY-1.0.md",
      ".dockerignore",
      ".gitignore",
    ];
    for (const relative of required) {
      expect(fs.existsSync(path.join(root, relative)), relative).toBe(true);
    }
    // Inert template only — never a real nested gitdir in the monorepo tree.
    expect(fs.existsSync(path.join(root, "vendor-src", ".git"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "vendor-src", "dot-git-fixture", "HEAD"), "utf8")).toMatch(/ref:/);
  });

  /**
   * D3 — Slice 3B desired: dockerignore off by default for code-intel.
   */
  it("D3 [desired] default ignore load does not apply dockerignore to tests/docs/samples", async () => {
    const engine = await IgnoreEngine.load(fixtureRoot());
    expect(engine.selectedSources).toEqual(["gitignore", "oagignore"]);
    expect(engine.shouldSkip("tests/fileCapabilities.security.test.ts", false)).toBeNull();
    expect(engine.shouldSkip("docs/security-overview.md", false)).toBeNull();
    expect(engine.shouldSkip("reports/last-scan.json", false)).toBeNull();
    expect(engine.shouldSkip("samples/sample-policy.ts", false)).toBeNull();
    expect(engine.shouldSkip("src/main.ts", false)).toBeNull();
  });

  /**
   * D3 + D4 via full scan — default includes focused tests/docs; vendor-src stays gitignored;
   * .git metadata remains excluded.
   */
  it("D3/D4 [desired] kernel scan includes tests/docs; omits gitignored vendor-src and .git", async () => {
    const workspace = materializeFixtureWithNestedGit();
    const scan = await runKernelWorkspaceScan(workspace);
    const paths = indexedPaths(scan);
    const skipSummary = scan.unifiedGraph.diagnostics.join("\n");

    expect(paths.some((entry) => entry.includes("src/main.ts"))).toBe(true);
    expect(paths.some((entry) => entry.includes("tests/fileCapabilities.security.test.ts"))).toBe(true);
    expect(paths.some((entry) => entry.includes("docs/security-overview.md"))).toBe(true);
    expect(paths.some((entry) => entry.includes("vendor-src/lib/nested.ts"))).toBe(false);
    expect(paths.some((entry) => entry.includes("vendor-src/.git"))).toBe(false);

    expect(skipSummary).not.toMatch(/dockerignore/i);
    expect(skipSummary).toMatch(/gitignore/i);
    const engine = await IgnoreEngine.load(workspace);
    expect(engine.shouldSkip("vendor-src/.git", true)?.reason).toBe("git_metadata");
    expect(engine.shouldSkip("vendor-src/.git/HEAD", false)?.reason).toBe("git_metadata");
  });

  /**
   * D4 — Slice 3B desired: deliberate include of nested source without .git metadata.
   */
  it("D4 [desired] --include vendor-src/** admits nested source and never scans .git", async () => {
    const workspace = materializeFixtureWithNestedGit();
    const { createDefaultScanPolicy } = await import("@openagentgraph/kernel");
    const engine = await IgnoreEngine.load(workspace);
    expect(engine.shouldSkip("vendor-src/lib/nested.ts", false)?.reason).toBe("gitignore");
    expect(engine.shouldSkip("vendor-src/.git/HEAD", false)?.reason).toBe("git_metadata");

    const scan = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        includes: [{ pattern: "vendor-src/**", raw: "vendor-src/**", origin: "cli_include" }],
      }),
    });
    const paths = indexedPaths(scan);
    expect(paths.some((entry) => entry.includes("vendor-src/lib/nested.ts"))).toBe(true);
    expect(paths.some((entry) => entry.includes("vendor-src/.git"))).toBe(false);
  });

  /**
   * D5 — Slice 5A desired: dockerignore opt-in hard-warns when security tests/docs excluded.
   */
  it("D5 [desired] graph:context hard-warns when security tests/docs are policy-excluded", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runGraphContextCli } = await import("./graphContext.js");
    const result = await runGraphContextCli([
      "--workspace",
      fixtureRoot(),
      "--goal",
      "file-capability security, sender validation, symlink containment, photo IPC handlers, and regression tests",
      "--intent",
      "security",
      "--include-verification",
      "--json",
      "--budget",
      "12000",
      "--ignore-sources",
      "gitignore,oagignore,dockerignore",
      "--refresh",
    ]);
    logSpy.mockRestore();

    expect(result.status).toBe("graph_context_needs_attention");
    const warnings = result.coverageWarnings ?? [];
    expect(warnings.some((w) => w.severity === "hard" && /scan_policy|dockerignore|excluded/i.test(w.code + w.detail))).toBe(true);
  });

  /**
   * D6/D7 — live CLI path: security intent + full security file set.
   */
  it("D6/D7 [desired] graph:context security goal selects source set and focused test", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runGraphContextCli } = await import("./graphContext.js");
    const result = await runGraphContextCli([
      "--workspace",
      fixtureRoot(),
      "--goal",
      "security architecture for main process IPC",
      "--intent",
      "security",
      "--include-verification",
      "--json",
      "--refresh",
    ]);
    logSpy.mockRestore();

    expect(result.resolvedIntent).toBe("security");
    expect(result.taskVerification?.goalIntent).toBe("security");
    const readFirst = (result.readFirstNodes ?? []).map((node) => node.path ?? node.label);
    const likely = [
      ...(result.taskVerification?.likelyFiles ?? []),
      ...(result.taskVerification?.likelyTests ?? []),
      ...readFirst,
    ];
    expect(readFirst.some((value) => /preload\.cjs/i.test(value ?? ""))).toBe(true);
    const desiredSecurityFiles = [
      "src/main.ts",
      "src/preload.cjs",
      "src/securityPolicy.ts",
      "src/fileCapabilities.ts",
      "tests/fileCapabilities.security.test.ts",
    ];
    expect(desiredSecurityFiles.every((file) => likely.some((entry) => (entry ?? "").includes(file)))).toBe(true);
    expect((result.taskVerification?.likelyTests ?? []).length).toBeGreaterThan(0);
  });

  /**
   * D8/D9 — harness metadata + verification map from the on-disk fixture (Slice 4B desired).
   */
  it("D8/D9 [desired] fixture workflow yields product commands; no traps; install not recommended", async () => {
    const { buildVerificationMap } = await import("@openagentgraph/shared");
    const metadata = loadHarnessWorkspaceMetadata(fixtureRoot());
    expect(Object.keys(metadata.workflowTexts ?? {})).toContain(".github/workflows/ci.yml");

    const scan = await runKernelWorkspaceScan(fixtureRoot());
    const map = buildVerificationMap(scan.unifiedGraph, metadata);
    const commands = map.commands.map((entry) => entry.command);

    expect(commands.some((command) => /working-directory:|<<|import os|^fi$|^if\b/i.test(command))).toBe(false);
    expect(commands.some((command) => command === "npm test" || command === "npm run test")).toBe(true);
    expect(commands).toContain("cmake -S . -B build");
    expect(map.commands.some((entry) => entry.category === "install")).toBe(true);
    expect(map.recommendedDefault.some((command) => /install|npm ci/i.test(command))).toBe(false);

    const plan = buildTaskVerificationPlan({
      graph: scan.unifiedGraph,
      goal: "implement file capability security policy and tests",
      metadata,
    });
    const emitted = [
      ...plan.suggestedCommands,
      ...plan.verificationPlan.afterEditing,
      ...plan.verificationPlan.fallback,
      ...map.recommendedDefault,
    ];
    expect(emitted.some((command) => /install|npm ci/i.test(command))).toBe(false);
  });

  /**
   * D10 — Slice 5B desired: honest graph:check when harness fails.
   */
  it("D10 [desired] graph:check needs_attention when fusion passes but harness fails", async () => {
    const { runGraphCheckCli } = await import("./graphCheck.js");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    const result = await runGraphCheckCli([
      "--workspace",
      fixtureRoot(),
      "--json",
      "--mode",
      "warn",
    ]);
    // warn mode must not set nonzero exit even when combined ok is false
    expect(process.exitCode === undefined || process.exitCode === 0).toBe(true);
    process.exitCode = previousExit;
    logSpy.mockRestore();

    expect(result.fusionOk).toBe(true);
    expect(result.harnessOk).toBe(false);
    expect(result.agentHarnessReport.ok).toBe(false);
    expect(result.agentHarnessReport.specQualityScore).toBeLessThan(70);
    expect(result.ok).toBe(false);
    expect(result.status).toBe("graph_check_needs_attention");
    expect(result.failingComponents).toContain("harness");
    expect(result.reasonCodes).toContain("harness_not_ready");
  });

  /**
   * D11 — Slice 7 remediation: richer Python/C semantic edges.
   */
  it("D11 [current] mixed fixture scanners remain structural-only for python/cpp capability", async () => {
    const scan = await runKernelWorkspaceScan(fixtureRoot());
    const diagnostics = scan.unifiedGraph.diagnostics.join("\n");
    const paths = indexedPaths(scan);

    // Python / C sources should be present when not dockerignored (they are not under tests/docs).
    expect(paths.some((entry) => /python\/backend\.py$/i.test(entry) || entry.endsWith("backend.py"))).toBe(true);
    expect(paths.some((entry) => /core\.(c|h)$/i.test(entry))).toBe(true);

    const structuralHints = /T1 structural|AST-level semantic edges are not enabled|clang semantic edges are not enabled/i;
    expect(structuralHints.test(diagnostics)).toBe(true);

    const semanticCallEdges = (scan.unifiedGraph.edges ?? []).filter((edge) => {
      const kind = String(edge.kind ?? "");
      return /call/i.test(kind) && edge.provenance === "extracted" && edge.scannerId === "python";
    });
    // Characterize: no python AST call edges in baseline structural mode.
    expect(semanticCallEdges.length).toBe(0);
  });

  /**
   * D12 — live context noise for stale plan (Slice 5A desired).
   */
  it("D12 [desired] context noise marks PLAN-STALE as high severity when oversized", async () => {
    const scan = await runKernelWorkspaceScan(fixtureRoot());
    const noise = evaluateContextNoise(scan.unifiedGraph, {
      rootPlanFiles: ["PLAN-STALE-SECURITY-1.0.md"],
      largeFilePaths: ["PLAN-STALE-SECURITY-1.0.md"],
    });
    const stale = noise.noiseItems.filter((item) => item.kind === "stale_plan");
    expect(stale[0]?.severity).toBe("high");
  });
});
