/**
 * Slice 5A: intent classifier, path scoring, budget reservation.
 */
import { describe, expect, it } from "vitest";
import {
  buildGraphAgentContextPack,
  GraphContextBudgetError,
} from "./graphAgentContextPack.js";
import {
  classifyGoalTaskIntent,
  parseContextTaskIntent,
  scorePathForGoalIntent,
  buildTaskVerificationPlan,
} from "./graphVerificationPlan.js";
import type { UnifiedCodeGraph } from "./codeGraph.js";

const SECURITY_GOAL =
  "file-capability security, sender validation, symlink containment, photo IPC handlers, and regression tests";

function securityGraph(): UnifiedCodeGraph {
  const paths = [
    "src/main.ts",
    "src/fileCapabilities.ts",
    "src/securityPolicy.ts",
    "src/preload.cjs",
    "tests/fileCapabilities.security.test.ts",
    "docs/security-overview.md",
    "PLAN-STALE-SECURITY-1.0.md",
    "package.json",
  ];
  return {
    schemaVersion: "1",
    workspaceRoot: "/workspace",
    generatedAt: "2026-08-05T00:00:00.000Z",
    activeScannerIds: ["typescript"],
    diagnostics: [],
    nodes: paths.map((filePath, index) => ({
      id: `n${index}`,
      kind: filePath.endsWith(".md")
        ? "doc_file"
        : /test/i.test(filePath)
          ? "test"
          : filePath.endsWith("package.json")
            ? "config_file"
            : "code_file",
      label: filePath.split("/").pop() ?? filePath,
      path: filePath,
      metadata: filePath.startsWith("PLAN-") ? { fileSizeBytes: 40_000 } : undefined,
    })),
    edges: [],
  };
}

describe("parseContextTaskIntent", () => {
  it("accepts stable vocabulary and rejects invalid values", () => {
    expect(parseContextTaskIntent("security")).toBe("security");
    expect(parseContextTaskIntent("AUTO")).toBe("auto");
    expect(() => parseContextTaskIntent("nope")).toThrow(/Unknown --intent/);
  });
});

describe("classifyGoalTaskIntent (Slice 5A)", () => {
  it("classifies security implementation goals as security", () => {
    expect(classifyGoalTaskIntent(SECURITY_GOAL, "balanced")).toBe("security");
    expect(classifyGoalTaskIntent("security architecture for main process IPC", "balanced")).toBe("security");
    expect(classifyGoalTaskIntent("implement file capability security policy and tests", "balanced")).toBe("security");
  });

  it("negative control: document phrasing is docs", () => {
    expect(classifyGoalTaskIntent("document the security architecture", "balanced")).toBe("docs");
  });

  it("setup intent only when clearly requested", () => {
    expect(classifyGoalTaskIntent("bootstrap and setup the project", "balanced")).toBe("setup");
    expect(classifyGoalTaskIntent("security tooling install guide for docs", "balanced")).not.toBe("setup");
  });

  it("setup intent surfaces install in beforeEditing / fallback (not after-edit)", () => {
    const graph = securityGraph();
    const plan = buildTaskVerificationPlan({
      graph,
      goal: "bootstrap and setup the project",
      intentHint: "setup",
      metadata: {
        packageScripts: {
          build: "tsc --noEmit",
          test: "vitest run",
          lint: "eslint .",
          install: "echo fixture-install-noop",
        },
        workflowTexts: {
          ".github/workflows/ci.yml": [
            "name: ci",
            "jobs:",
            "  unit:",
            "    steps:",
            "      - run: npm ci",
            "      - run: npm test",
          ].join("\n"),
        },
      },
    });
    expect(plan.goalIntent).toBe("setup");
    const bootstrap = [...plan.verificationPlan.beforeEditing, ...plan.verificationPlan.fallback, ...plan.suggestedCommands];
    expect(bootstrap.some((command) => /npm ci|npm run install/i.test(command))).toBe(true);
    expect(plan.verificationPlan.afterEditing.some((command) => /npm ci|npm run install/i.test(command))).toBe(false);
  });

  it("generic orientation stays general/balanced", () => {
    expect(classifyGoalTaskIntent("orient me", "balanced")).toBe("general");
  });
});

describe("security path selection", () => {
  it("scores and selects the five required SourceBrief security paths", () => {
    const graph = securityGraph();
    const plan = buildTaskVerificationPlan({
      graph,
      goal: SECURITY_GOAL,
      readFirstPaths: ["src/main.ts", "src/preload.cjs"],
      relevantDocPaths: ["docs/security-overview.md", "PLAN-STALE-SECURITY-1.0.md"],
    });
    expect(plan.goalIntent).toBe("security");
    const selected = new Set([...plan.likelyFiles, ...plan.likelyTests]);
    for (const required of [
      "src/main.ts",
      "src/fileCapabilities.ts",
      "src/preload.cjs",
      "src/securityPolicy.ts",
      "tests/fileCapabilities.security.test.ts",
    ]) {
      expect(selected.has(required), required).toBe(true);
    }
    expect(plan.likelyTests.length).toBeGreaterThan(0);
    expect(scorePathForGoalIntent("tests/fileCapabilities.security.test.ts", "security", ["security"])).toBeGreaterThan(
      scorePathForGoalIntent("PLAN-STALE-SECURITY-1.0.md", "security", ["security"])
    );
  });
});

describe("context pack budget + intent", () => {
  it("explicit intent wins and reports intent fields", () => {
    const pack = buildGraphAgentContextPack(securityGraph(), {
      goal: "document something",
      intent: "security",
      includeVerification: true,
      budget: 12_000,
    });
    expect(pack.requestedIntent).toBe("security");
    expect(pack.resolvedIntent).toBe("security");
    expect(pack.intentSource).toBe("explicit");
  });

  it("retains focused test under constrained budget", () => {
    const options = {
      goal: SECURITY_GOAL,
      intent: "security" as const,
      includeVerification: true,
      contextNoiseDiagnostics: {
        rootPlanFiles: ["PLAN-STALE-SECURITY-1.0.md"],
        largeFilePaths: ["PLAN-STALE-SECURITY-1.0.md"],
      },
    };
    // 4,500 cannot hold this pack's protected content: an explicit budget error, never an oversized pack
    // (this case previously accepted an over-budget result while checking retention).
    expect(() => buildGraphAgentContextPack(securityGraph(), { ...options, budget: 4_500 })).toThrow(GraphContextBudgetError);
    // At the smallest fitting budget (maximal trimming pressure) the focused test must still be retained.
    let budget = 4_500;
    let pack: ReturnType<typeof buildGraphAgentContextPack> | undefined;
    for (let step = 0; step < 4 && !pack; step += 1) {
      try {
        pack = buildGraphAgentContextPack(securityGraph(), { ...options, budget });
      } catch (error) {
        budget = (error as GraphContextBudgetError).measuredSize;
      }
    }
    expect(pack).toBeDefined();
    if (!pack) return;
    expect(JSON.stringify(pack).length).toBeLessThanOrEqual(budget);
    const paths = [
      ...(pack.taskVerification?.likelyTests ?? []),
      ...(pack.taskVerification?.likelyFiles ?? []),
      ...pack.readFirstNodes.map((n) => n.path ?? ""),
    ];
    expect(paths.some((p) => /fileCapabilities\.security\.test/i.test(p))).toBe(true);
    expect(pack.contextNoise.noiseItems.some((i) => i.kind === "stale_plan" && i.severity === "high")).toBe(true);
  });

  it("emits hard warning when scan policy excludes requested tests", () => {
    const pack = buildGraphAgentContextPack(securityGraph(), {
      goal: SECURITY_GOAL,
      intent: "security",
      includeVerification: true,
      scanPolicyDiagnostics: {
        coverage: [
          {
            kind: "tests",
            path: "tests/fileCapabilities.security.test.ts",
            status: "excluded",
            reasonCode: "dockerignore",
            detail: "Skipped by dockerignore rule 'tests/'.",
            hardWarning: true,
          },
        ],
      },
    });
    expect(pack.status).toBe("graph_context_needs_attention");
    expect(pack.coverageWarnings?.some((w) => w.severity === "hard" && /dockerignore/i.test(w.code + w.detail))).toBe(true);
  });
});
