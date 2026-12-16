/**
 * Characterization tests for fixture-sourcebrief-security defects.
 *
 * Slice 1 documents CURRENT defective behavior so the suite stays green.
 * Each case names the remediation slice that should flip assertions to the
 * desired end-state (see PHASE0-AUDIT.md / CODEX-PHASE0-REVIEW.md).
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph } from "./codeGraph.js";
import { evaluateContextNoise, CONTEXT_NOISE_STALE_PLAN_PATTERN } from "./graphContextNoise.js";
import {
  buildTaskVerificationPlan,
  classifyGoalTaskIntent,
} from "./graphVerificationPlan.js";
import { buildVerificationMap } from "./graphVerificationMap.js";

const FIXTURE_NAME = "fixture-sourcebrief-security";

function fixtureRoot() {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../tests/fixtures/graph",
    FIXTURE_NAME
  );
}

function readFixtureWorkflow(): string {
  return fs.readFileSync(path.join(fixtureRoot(), ".github", "workflows", "ci.yml"), "utf8");
}

function readFixturePackageScripts(): Record<string, string> {
  const raw = JSON.parse(fs.readFileSync(path.join(fixtureRoot(), "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  return raw.scripts ?? {};
}

function securitySourceGraph(): UnifiedCodeGraph {
  const paths = [
    "src/main.ts",
    "src/fileCapabilities.ts",
    "src/securityPolicy.ts",
    "src/preload.cjs",
    "tests/fileCapabilities.security.test.ts",
    "docs/security-overview.md",
    "PLAN-STALE-SECURITY-1.0.md",
    ".github/workflows/ci.yml",
    "package.json",
  ];
  return {
    schemaVersion: "1",
    workspaceRoot: "/workspace",
    generatedAt: "2026-08-05T00:00:00.000Z",
    activeScannerIds: ["typescript"],
    diagnostics: [],
    nodes: paths.map((filePath, index) => {
      const kind = filePath.endsWith(".md")
        ? "doc_file"
        : /tests?|spec/i.test(filePath)
          ? "test"
          : filePath.includes("workflows/") || filePath.endsWith("package.json")
            ? "config_file"
            : "code_file";
      return {
        id: `node:${index}`,
        kind,
        label: filePath.split("/").pop() ?? filePath,
        path: filePath,
      };
    }),
    edges: [],
  };
}

const SECURITY_IMPLEMENTATION_GOAL = "security architecture for main process IPC";
const SECURITY_CAPABILITY_GOAL = "implement file capability security policy and tests";

describe("fixture-sourcebrief-security characterization (shared)", () => {
  it("fixture workflow and package scripts exist for extraction tests", () => {
    expect(fs.existsSync(path.join(fixtureRoot(), "src", "main.ts"))).toBe(true);
    expect(fs.existsSync(path.join(fixtureRoot(), "src", "preload.cjs"))).toBe(true);
    expect(fs.existsSync(path.join(fixtureRoot(), "tests", "fileCapabilities.security.test.ts"))).toBe(true);
    expect(readFixtureWorkflow()).toMatch(/working-directory:/);
    expect(readFixturePackageScripts().test).toBeTruthy();
  });

  /**
   * D6 — Slice 5A desired: security implementation goals are not docs.
   */
  it("D6 [desired] security implementation goals classify as security (not docs)", () => {
    expect(classifyGoalTaskIntent(SECURITY_IMPLEMENTATION_GOAL, "balanced")).toBe("security");
    expect(classifyGoalTaskIntent(SECURITY_CAPABILITY_GOAL, "balanced")).toBe("security");
    expect(classifyGoalTaskIntent(
      "file-capability security, sender validation, symlink containment, photo IPC handlers, and regression tests",
      "balanced"
    )).toBe("security");
    // Negative control: docs-writing phrasing
    expect(classifyGoalTaskIntent("document the security architecture", "balanced")).toBe("docs");
  });

  /**
   * D7 — Slice 5A desired: full Electron security file set + focused test selected.
   */
  it("D7 [desired] security goal selects full security source set and focused test", () => {
    const graph = securitySourceGraph();
    const metadata = {
      packageScripts: readFixturePackageScripts(),
      workflowTexts: { ".github/workflows/ci.yml": readFixtureWorkflow() },
    };
    const plan = buildTaskVerificationPlan({
      graph,
      goal: SECURITY_IMPLEMENTATION_GOAL,
      metadata,
      readFirstPaths: ["src/main.ts", "src/preload.cjs", "src/securityPolicy.ts", "src/fileCapabilities.ts"],
      relevantDocPaths: ["docs/security-overview.md", "PLAN-STALE-SECURITY-1.0.md"],
    });

    expect(plan.goalIntent).toBe("security");
    // Stale plan must not dominate docsToCheck over security overview
    expect(plan.docsToCheck[0] ?? "").not.toMatch(/PLAN-STALE/i);
    const desiredSecurityFiles = [
      "src/main.ts",
      "src/preload.cjs",
      "src/securityPolicy.ts",
      "src/fileCapabilities.ts",
      "tests/fileCapabilities.security.test.ts",
    ];
    const selected = new Set([...plan.likelyFiles, ...plan.likelyTests]);
    expect(selected.has("src/preload.cjs")).toBe(true);
    expect(desiredSecurityFiles.every((file) => selected.has(file))).toBe(true);
  });

  /**
   * D8 — Slice 4B desired: YAML-aware extraction drops non-commands.
   */
  it("D8 [desired] workflow extraction keeps product commands and drops YAML/shell/heredoc traps", () => {
    const map = buildVerificationMap(securitySourceGraph(), {
      packageScripts: readFixturePackageScripts(),
      workflowTexts: { ".github/workflows/ci.yml": readFixtureWorkflow() },
    });
    const commands = map.commands.map((entry) => entry.command);

    expect(commands.some((command) => command === "npm test" || command === "npm run test")).toBe(true);
    expect(commands).toContain("npm run build");
    expect(commands).toContain("cmake -S . -B build");

    const trapPatterns = [
      /working-directory:/i,
      /^if\b/i,
      /^fi$/i,
      /^set -e$/i,
      /<<['"]?PY/i,
      /^import\s+os$/i,
      /^print\(/i,
      /^PY$/i,
      /^name:/i,
    ];
    const traps = commands.filter((command) => trapPatterns.some((pattern) => pattern.test(command)));
    expect(traps).toEqual([]);
    expect(map.conflicts.some((conflict) => conflict.category === "build")).toBe(false);
  });

  /**
   * D9 — Slice 4B desired: install evidence retained; not after-edit verification for non-setup goals.
   */
  it("D9 [desired] install is evidence-only; absent from non-setup recommended/after-edit paths", () => {
    const metadata = {
      packageScripts: readFixturePackageScripts(),
      workflowTexts: { ".github/workflows/ci.yml": readFixtureWorkflow() },
    };
    const map = buildVerificationMap(securitySourceGraph(), metadata);
    expect(map.commands.some((entry) => entry.category === "install")).toBe(true);
    expect(map.recommendedDefault.some((command) => /install|npm ci/i.test(command))).toBe(false);

    const plan = buildTaskVerificationPlan({
      graph: securitySourceGraph(),
      goal: SECURITY_IMPLEMENTATION_GOAL,
      metadata,
    });
    const emitted = [
      ...plan.suggestedCommands,
      ...plan.verificationPlan.afterEditing,
      ...plan.verificationPlan.fallback,
    ];
    expect(emitted.some((command) => /^run:\s+/i.test(command) || /working-directory:/i.test(command))).toBe(false);
    expect(emitted.some((command) => /npm ci|npm run install/i.test(command))).toBe(false);
  });

  /**
   * D12 — Slice 5A desired: stale oversized handoff is high-severity noise.
   */
  it("D12 [desired] stale oversized PLAN file is high-severity noise", () => {
    const planName = "PLAN-STALE-SECURITY-1.0.md";
    expect(CONTEXT_NOISE_STALE_PLAN_PATTERN.test(planName)).toBe(true);

    const graph = securitySourceGraph();
    const planPath = path.join(fixtureRoot(), planName);
    const bytes = fs.statSync(planPath).size;
    expect(bytes).toBeGreaterThan(32_768);

    const noise = evaluateContextNoise(graph, {
      rootPlanFiles: [planName],
      largeFilePaths: [planName],
      brokenDocLinkCount: 0,
    });
    const stale = noise.noiseItems.filter((item) => item.kind === "stale_plan");
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.every((item) => item.severity === "high")).toBe(true);
    expect(noise.noiseItems.some((item) => item.kind === "large_file" && item.path === planName)).toBe(true);
  });
});
