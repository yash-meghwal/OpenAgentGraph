/**
 * Slice 4B acceptance matrix V1–V40 (workflow extraction + filter).
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import {
  extractGitHubActionsVerificationCommands,
  filterShellScriptLines,
  normalizeWorkingDirectory,
  WORKFLOW_MAX_BYTES,
} from "./graphWorkflowExtraction.js";
import {
  buildVerificationMap,
  type GraphVerificationMap,
} from "./graphVerificationMap.js";
import { buildTaskVerificationPlan } from "./graphVerificationPlan.js";
import type { UnifiedCodeGraph } from "./codeGraph.js";

const SB = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../tests/fixtures/graph/fixture-sourcebrief-security"
);

function readSbWorkflow() {
  return fs.readFileSync(path.join(SB, ".github", "workflows", "ci.yml"), "utf8");
}

function readSbScripts() {
  return (JSON.parse(fs.readFileSync(path.join(SB, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  }).scripts ?? {};
}

function sbGraph(): UnifiedCodeGraph {
  return {
    schemaVersion: "1",
    workspaceRoot: SB,
    generatedAt: "2026-08-05T00:00:00.000Z",
    activeScannerIds: ["typescript"],
    diagnostics: [],
    nodes: [
      { id: "1", kind: "code_file", label: "main.ts", path: "src/main.ts" },
      { id: "2", kind: "test", label: "sec.test.ts", path: "tests/fileCapabilities.security.test.ts" },
      { id: "3", kind: "config_file", label: "package.json", path: "package.json" },
      { id: "4", kind: "config_file", label: "ci.yml", path: ".github/workflows/ci.yml" },
    ],
    edges: [],
  };
}

function sbMap(options?: Parameters<typeof buildVerificationMap>[2]): GraphVerificationMap {
  return buildVerificationMap(
    sbGraph(),
    {
      packageScripts: readSbScripts(),
      workflowTexts: { ".github/workflows/ci.yml": readSbWorkflow() },
    },
    options
  );
}

function commandsOf(map: GraphVerificationMap) {
  return map.commands.map((c) => c.command);
}

describe("normalizeWorkingDirectory", () => {
  it("V25 rejects absolute working-directory", () => {
    expect(normalizeWorkingDirectory("/abs").ok).toBe(false);
    expect(normalizeWorkingDirectory("C:\\temp").ok).toBe(false);
    expect(normalizeWorkingDirectory("//unc/share").ok).toBe(false);
  });

  it("V26 rejects workspace-escaping working-directory", () => {
    expect(normalizeWorkingDirectory("../escape").ok).toBe(false);
    expect(normalizeWorkingDirectory("a/../../b").ok).toBe(false);
  });

  it("V1 normalizes relative cwd and dot", () => {
    expect(normalizeWorkingDirectory(".")).toEqual({ ok: true, value: "." });
    expect(normalizeWorkingDirectory("native")).toEqual({ ok: true, value: "native" });
    expect(normalizeWorkingDirectory("./packages/cli")).toEqual({ ok: true, value: "packages/cli" });
  });
});

describe("filterShellScriptLines", () => {
  const meta = { sourceFile: "wf.yml", jobId: "unit", stepIndex: 0 };

  it("V6/V7/V8/V9 suppress control flow and heredoc body", () => {
    const script = [
      "set -e",
      "if [ -f package.json ]; then",
      "  npm test",
      "fi",
      "python - <<'PY'",
      "import os",
      "print(os.getcwd())",
      "PY",
    ].join("\n");
    const { commands, rejected } = filterShellScriptLines(script, meta);
    expect(commands).toEqual(["npm test"]);
    expect(rejected.some((r) => r.reasonCode === "shell_control_flow")).toBe(true);
    expect(rejected.some((r) => r.reasonCode === "heredoc_opener")).toBe(true);
    expect(rejected.some((r) => r.reasonCode === "heredoc_body")).toBe(true);
    expect(rejected.some((r) => r.reasonCode === "heredoc_terminator")).toBe(true);
    expect(commands.join("\n")).not.toMatch(/import os|print\(|^PY$|set -e|^if\b|^fi$/m);
  });

  it("V39 suppresses comments and blanks", () => {
    const { commands, rejected } = filterShellScriptLines("# hello\n\nnpm run lint\n", meta);
    expect(commands).toEqual(["npm run lint"]);
    expect(rejected.some((r) => r.reasonCode === "comment_or_blank")).toBe(true);
  });

  it("V38 preserves Windows-looking command strings as data", () => {
    const { commands } = filterShellScriptLines("cmd /c dir", meta);
    expect(commands).toEqual(["cmd /c dir"]);
  });
});

describe("SourceBrief workflow extraction (V1–V20, V30, V40)", () => {
  it("V1–V3/V11–V15 extracts legitimate commands with cwd provenance", () => {
    const { accepted } = extractGitHubActionsVerificationCommands(
      readSbWorkflow(),
      ".github/workflows/ci.yml"
    );
    const byCmd = (cmd: string) => accepted.filter((r) => r.command === cmd || r.command === "npm run test" && cmd === "npm test");
    expect(accepted.some((r) => r.command === "npm ci" && r.workingDirectory === "." && r.jobId === "unit")).toBe(true);
    expect(accepted.some((r) => r.command === "npm test" && r.workingDirectory === "." && r.jobId === "unit")).toBe(true);
    expect(accepted.some((r) => r.command === "npm run lint" && r.jobId === "unit")).toBe(true);
    expect(accepted.some((r) => r.command === "npm run build" && r.workingDirectory === "." && r.jobId === "build")).toBe(true);
    expect(
      accepted.some((r) => r.command === "cmake -S . -B build" && r.workingDirectory === "native" && r.jobId === "build")
    ).toBe(true);
    void byCmd;
  });

  it("V4/V5/V10 no YAML keys, env values, or step names as commands", () => {
    const { accepted } = extractGitHubActionsVerificationCommands(
      readSbWorkflow(),
      ".github/workflows/ci.yml"
    );
    const cmds = accepted.map((r) => r.command);
    expect(cmds.some((c) => /working-directory:/i.test(c))).toBe(false);
    expect(cmds.some((c) => /FIXTURE_API_KEY|NODE_ENV/i.test(c))).toBe(false);
    expect(cmds.some((c) => /^name:/i.test(c))).toBe(false);
    expect(cmds.some((c) => /^run:/i.test(c))).toBe(false);
  });

  it("V30 deterministic job/step/line order", () => {
    const a = extractGitHubActionsVerificationCommands(readSbWorkflow(), ".github/workflows/ci.yml").accepted;
    const b = extractGitHubActionsVerificationCommands(readSbWorkflow(), ".github/workflows/ci.yml").accepted;
    expect(a.map((r) => `${r.jobId}:${r.stepIndex}:${r.command}`)).toEqual(
      b.map((r) => `${r.jobId}:${r.stepIndex}:${r.command}`)
    );
    // unit job appears before build job
    const firstJob = a[0]?.jobId;
    expect(firstJob).toBe("unit");
  });

  it("V40 multi-job multi-step collects complete legitimate set", () => {
    const cmds = extractGitHubActionsVerificationCommands(readSbWorkflow(), ".github/workflows/ci.yml")
      .accepted.map((r) => r.command);
    for (const need of ["npm ci", "npm test", "npm run lint", "npm run build", "cmake -S . -B build"]) {
      expect(cmds).toContain(need);
    }
  });
});

describe("buildVerificationMap integration (D8 desired + conflicts)", () => {
  it("V16/V17/V18 no false conflicts for SourceBrief", () => {
    const map = sbMap();
    expect(map.conflicts).toEqual([]);
    const cmds = commandsOf(map);
    expect(cmds.some((c) => c === "npm test" || c === "npm run test")).toBe(true);
    expect(cmds).toContain("npm run build");
    expect(cmds).toContain("cmake -S . -B build");
  });

  it("V19/V20 install evidence retained but not recommended by default", () => {
    const map = sbMap();
    expect(map.commands.some((c) => c.category === "install")).toBe(true);
    expect(map.recommendedDefault.some((c) => /install|npm ci/i.test(c))).toBe(false);
  });

  it("V13 package scripts retained", () => {
    const cmds = commandsOf(sbMap());
    expect(cmds).toContain("npm run build");
    expect(cmds).toContain("npm run test");
    expect(cmds).toContain("npm run lint");
  });
});

describe("intent / plan policy (V21–V22)", () => {
  it("V21 install not in after-edit for security/test goal", () => {
    const plan = buildTaskVerificationPlan({
      graph: sbGraph(),
      goal: "implement file capability security policy and tests",
      metadata: {
        packageScripts: readSbScripts(),
        workflowTexts: { ".github/workflows/ci.yml": readSbWorkflow() },
      },
    });
    const emitted = [
      ...plan.suggestedCommands,
      ...plan.verificationPlan.afterEditing,
      ...plan.verificationPlan.fallback,
    ];
    expect(emitted.some((c) => /npm ci|npm run install/i.test(c))).toBe(false);
    expect(emitted.some((c) => /working-directory:|^if\b|^fi$|import os/i.test(c))).toBe(false);
  });

  it("V22 setup intent may recommend install", () => {
    const map = sbMap({ intentHint: "setup" });
    expect(map.recommendedDefault.some((c) => /install|npm ci/i.test(c))).toBe(true);
    const plan = buildTaskVerificationPlan({
      graph: sbGraph(),
      goal: "bootstrap and setup the project",
      intentHint: "setup",
      metadata: {
        packageScripts: readSbScripts(),
        workflowTexts: { ".github/workflows/ci.yml": readSbWorkflow() },
      },
    });
    const all = [
      ...plan.suggestedCommands,
      ...plan.verificationPlan.fallback,
      ...map.recommendedDefault,
    ];
    expect(all.some((c) => /install|npm ci/i.test(c))).toBe(true);
  });
});

describe("safety bounds (V23–V24, V27–V29, V31–V34)", () => {
  it("V23 malformed YAML fails closed", () => {
    const result = extractGitHubActionsVerificationCommands("jobs: [\n  : broken", "bad.yml");
    expect(result.accepted).toEqual([]);
    expect(result.rejected.some((r) => r.reasonCode === "yaml_parse_error")).toBe(true);
  });

  it("V24 oversized YAML fails closed", () => {
    const huge = `name: x\njobs:\n  j:\n    steps:\n      - run: ${"a".repeat(WORKFLOW_MAX_BYTES)}\n`;
    const result = extractGitHubActionsVerificationCommands(huge, "big.yml");
    expect(result.accepted).toEqual([]);
    expect(result.rejected.some((r) => r.reasonCode === "workflow_too_large")).toBe(true);
  });

  it("V27 quoted run scalar preserved", () => {
    const text = `
jobs:
  j:
    steps:
      - run: "npm run lint"
`;
    const { accepted } = extractGitHubActionsVerificationCommands(text, "q.yml");
    expect(accepted.map((r) => r.command)).toContain("npm run lint");
  });

  it("V28 folded > run treated as script text", () => {
    const text = `
jobs:
  j:
    steps:
      - run: >
          npm run build
`;
    const { accepted } = extractGitHubActionsVerificationCommands(text, "f.yml");
    expect(accepted.some((r) => /npm run build/.test(r.command))).toBe(true);
  });

  it("V29 aliases do not recurse forever", () => {
    const text = `
jobs: &jobs
  j:
    steps:
      - run: npm test
x: *jobs
`;
    // Even with alias, we only traverse jobs mapping once via WeakSet
    const result = extractGitHubActionsVerificationCommands(text, "alias.yml");
    expect(result.accepted.length).toBeLessThanOrEqual(8);
    expect(result.accepted.some((r) => r.command === "npm test")).toBe(true);
  });

  it("V31 dedupe script + CI equivalent prefers stable commands", () => {
    const map = sbMap();
    const builds = map.commands.filter((c) => c.command === "npm run build");
    // May appear with different sources/cwd but category+cmd+cwd dedupe keeps bounded
    expect(builds.length).toBeGreaterThanOrEqual(1);
    expect(builds.length).toBeLessThanOrEqual(3);
  });

  it("V32 no command execution during extraction (pure function)", () => {
    // If this ran shell, a malicious command would fail the test process.
    const text = `
jobs:
  j:
    steps:
      - run: |
          npm test
`;
    const { accepted } = extractGitHubActionsVerificationCommands(text, "pure.yml");
    expect(accepted.map((r) => r.command)).toEqual(["npm test"]);
  });

  it("V33/V34 public map shape compatibility", () => {
    const map = sbMap();
    expect(Array.isArray(map.commands)).toBe(true);
    expect(Array.isArray(map.recommendedDefault)).toBe(true);
    expect(Array.isArray(map.taskHints)).toBe(true);
    expect(Array.isArray(map.conflicts)).toBe(true);
    expect(Array.isArray(map.gaps)).toBe(true);
    for (const c of map.commands) {
      expect(c).toHaveProperty("command");
      expect(c).toHaveProperty("category");
      expect(c).toHaveProperty("confidence");
      expect(c).toHaveProperty("source");
    }
  });

  it("rejects invalid structure without regex fallback", () => {
    const result = extractGitHubActionsVerificationCommands("just a string", "s.yml");
    expect(result.accepted).toEqual([]);
    expect(result.rejected.some((r) => r.reasonCode === "invalid_structure" || r.reasonCode === "yaml_parse_error")).toBe(true);
  });

  it("V35-adjacent: non-string run rejected", () => {
    const text = `
jobs:
  j:
    steps:
      - run: [npm, test]
`;
    const result = extractGitHubActionsVerificationCommands(text, "arr.yml");
    expect(result.accepted).toEqual([]);
    expect(result.rejected.some((r) => r.reasonCode === "non_string_run")).toBe(true);
  });
});

describe("resource limits", () => {
  it("too many jobs is bounded", () => {
    const jobs = Array.from({ length: 80 }, (_, i) => `  j${i}:\n    steps:\n      - run: npm test\n`).join("");
    const text = `jobs:\n${jobs}`;
    const result = extractGitHubActionsVerificationCommands(text, "many.yml");
    expect(result.accepted.length).toBe(0);
    expect(result.rejected.some((r) => r.reasonCode === "resource_limit")).toBe(true);
  });
});

describe("merge-key / alias safety (GHSA-52cp-r559-cp3m defense-in-depth)", () => {
  /**
   * Small deterministic merge-key chain. Not a resource-exhaustion payload.
   * Asserts: extraction finishes, only jobs/steps run commands are accepted,
   * merged arbitrary metadata is not invented as commands.
   */
  it("merge-key chains do not invent commands from merged metadata", () => {
    const text = `
name: merge-safety
on: push
x-common: &common
  env:
    MERGED_SECRET: not-a-command
  defaults:
    run:
      working-directory: .
jobs:
  unit:
    <<: *common
    steps:
      - name: Real test
        run: npm test
      - name: Real lint
        run: npm run lint
  build:
    <<: *common
    steps:
      - run: npm run build
`;
    const started = Date.now();
    const result = extractGitHubActionsVerificationCommands(text, "merge.yml");
    const elapsedMs = Date.now() - started;
    // Generous non-flaky bound — patched js-yaml + caps should complete quickly.
    expect(elapsedMs).toBeLessThan(5_000);

    const cmds = result.accepted.map((r) => r.command).sort();
    expect(cmds).toEqual(["npm run build", "npm run lint", "npm test"].sort());
    // Merged env values must never become commands
    expect(cmds.some((c) => /MERGED_SECRET|not-a-command/i.test(c))).toBe(false);
    expect(result.accepted.every((r) => r.workingDirectory === ".")).toBe(true);
  });

  it("plain GHA on key still parses with DEFAULT_SCHEMA (boolean-key safety)", () => {
    // YAML 1.1 can treat unquoted "on"/"off"/"yes"/"no" specially in some contexts.
    // GitHub Actions requires the workflow trigger key to remain the string "on".
    const text = `
on: [push, pull_request]
jobs:
  j:
    steps:
      - run: npm test
`;
    const result = extractGitHubActionsVerificationCommands(text, "on-key.yml");
    expect(result.accepted.map((r) => r.command)).toEqual(["npm test"]);
    expect(result.rejected.some((r) => r.reasonCode === "yaml_parse_error")).toBe(false);
  });

  it("merge keys outside jobs/steps cannot inject run commands", () => {
    const text = `
anchor: &meta
  run: echo should-not-run
  working-directory: /etc
jobs:
  j:
    <<: *meta
    steps:
      - run: npm test
`;
    const result = extractGitHubActionsVerificationCommands(text, "merge-inject.yml");
    // Only step-level run is accepted; merged job-level "run" is not a GHA step command
    expect(result.accepted.map((r) => r.command)).toEqual(["npm test"]);
    expect(result.accepted.some((r) => r.command.includes("should-not-run"))).toBe(false);
    expect(result.accepted.some((r) => r.workingDirectory === "/etc")).toBe(false);
  });
});
