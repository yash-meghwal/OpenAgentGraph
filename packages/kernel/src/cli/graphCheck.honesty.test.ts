/**
 * Slice 5B — honest graph:check status truth table + subprocess exit evidence.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGraphCheckOutcome, type GraphCheckOutcome } from "./graphCheck.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(packageRoot, "../..");
const sourcebriefFixture = path.join(
  repoRoot,
  "tests/fixtures/graph/fixture-sourcebrief-security"
);

function expectTruthTable(
  fusionOk: boolean,
  harnessOk: boolean,
  expected: Pick<GraphCheckOutcome, "status" | "ok" | "resultLabel">
) {
  const outcome = resolveGraphCheckOutcome({ fusionOk, harnessOk });
  expect(outcome.fusionOk).toBe(fusionOk);
  expect(outcome.harnessOk).toBe(harnessOk);
  expect(outcome.status).toBe(expected.status);
  expect(outcome.ok).toBe(expected.ok);
  expect(outcome.resultLabel).toBe(expected.resultLabel);
  if (expected.ok) {
    expect(outcome.failingComponents).toEqual([]);
    expect(outcome.reasonCodes).toEqual([]);
  } else {
    expect(outcome.failingComponents.length).toBeGreaterThan(0);
    expect(outcome.reasonCodes.length).toBeGreaterThan(0);
  }
  // Never claim PASS when ok is false.
  if (!outcome.ok) {
    expect(outcome.resultLabel).not.toBe("PASS");
    expect(outcome.status).not.toBe("graph_check_passed");
  }
}

describe("resolveGraphCheckOutcome truth table (Slice 5B)", () => {
  it("1 graph pass + harness pass → passed / ok true", () => {
    expectTruthTable(true, true, {
      status: "graph_check_passed",
      ok: true,
      resultLabel: "PASS",
    });
  });

  it("2 graph pass + harness fail → needs_attention / ok false", () => {
    const outcome = resolveGraphCheckOutcome({ fusionOk: true, harnessOk: false });
    expect(outcome.status).toBe("graph_check_needs_attention");
    expect(outcome.ok).toBe(false);
    expect(outcome.fusionOk).toBe(true);
    expect(outcome.harnessOk).toBe(false);
    expect(outcome.failingComponents).toEqual(["harness"]);
    expect(outcome.reasonCodes).toContain("harness_not_ready");
    expect(outcome.resultLabel).toBe("NEEDS ATTENTION");
  });

  it("3 graph fail + harness pass → failed / ok false", () => {
    const outcome = resolveGraphCheckOutcome({ fusionOk: false, harnessOk: true });
    expect(outcome.status).toBe("graph_check_failed");
    expect(outcome.ok).toBe(false);
    expect(outcome.fusionOk).toBe(false);
    expect(outcome.harnessOk).toBe(true);
    expect(outcome.failingComponents).toEqual(["fusion"]);
    expect(outcome.reasonCodes).toContain("fusion_failed");
    expect(outcome.resultLabel).toBe("FAIL");
  });

  it("4 graph fail + harness fail → failed / ok false (both components)", () => {
    const outcome = resolveGraphCheckOutcome({ fusionOk: false, harnessOk: false });
    expect(outcome.status).toBe("graph_check_failed");
    expect(outcome.ok).toBe(false);
    expect(outcome.failingComponents).toEqual(["fusion", "harness"]);
    expect(outcome.reasonCodes).toEqual(["fusion_failed", "harness_not_ready"]);
    expect(outcome.resultLabel).toBe("FAIL");
  });
});

describe("graph:check SourceBrief D10 + exit modes (subprocess)", () => {
  const temps: string[] = [];

  afterEach(() => {
    for (const dir of temps.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function copyFixture() {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "oag-5b-check-"));
    temps.push(dest);
    fs.cpSync(sourcebriefFixture, dest, { recursive: true });
    return dest;
  }

  function runCheck(workspace: string, mode: "hard" | "warn", human = false) {
    const entry = path.join(packageRoot, "dist/cli/graphCheck.js");
    const args = [
      entry,
      "--workspace",
      workspace,
      "--mode",
      mode,
      ...(human ? [] : ["--json"]),
    ];
    return spawnSync(process.execPath, args, {
      encoding: "utf8",
      env: { ...process.env, VITEST: undefined },
      cwd: repoRoot,
    });
  }

  it("8 SourceBrief D10 exact: fusion pass + harness fail → needs_attention", () => {
    const ws = copyFixture();
    const result = runCheck(ws, "warn");
    expect(result.status, result.stderr || result.stdout).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      status: string;
      fusionOk: boolean;
      harnessOk: boolean;
      agentHarnessReport: { ok: boolean; specQualityScore: number };
      failingComponents: string[];
      reasonCodes: string[];
    };
    expect(payload.fusionOk).toBe(true);
    expect(payload.harnessOk).toBe(false);
    expect(payload.agentHarnessReport.ok).toBe(false);
    expect(payload.agentHarnessReport.specQualityScore).toBeLessThan(70);
    expect(payload.ok).toBe(false);
    expect(payload.status).toBe("graph_check_needs_attention");
    expect(payload.failingComponents).toContain("harness");
    expect(payload.reasonCodes).toContain("harness_not_ready");
    // No contradictory success fields
    expect(payload.status).not.toBe("graph_check_passed");
  });

  it("5 hard-mode exit nonzero for needs-attention", () => {
    const ws = copyFixture();
    const result = runCheck(ws, "hard");
    expect(result.status).not.toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; status: string };
    expect(payload.ok).toBe(false);
    expect(payload.status).toBe("graph_check_needs_attention");
  });

  it("6 warn-mode exit zero while payload remains false", () => {
    const ws = copyFixture();
    const result = runCheck(ws, "warn");
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as { ok: boolean; status: string };
    expect(payload.ok).toBe(false);
    expect(payload.status).toBe("graph_check_needs_attention");
  });

  it("7 JSON/human parity — human final line is not PASS", () => {
    const ws = copyFixture();
    const jsonResult = runCheck(ws, "warn");
    const humanResult = runCheck(ws, "warn", true);
    expect(jsonResult.status).toBe(0);
    expect(humanResult.status).toBe(0);
    const payload = JSON.parse(jsonResult.stdout) as {
      ok: boolean;
      status: string;
      fusionOk: boolean;
      harnessOk: boolean;
    };
    expect(payload.ok).toBe(false);
    expect(payload.status).toBe("graph_check_needs_attention");
    expect(humanResult.stdout).toMatch(/Result: NEEDS ATTENTION/);
    expect(humanResult.stdout).not.toMatch(/Result: PASS/);
    expect(humanResult.stdout).toMatch(/Fusion: PASS/);
    expect(humanResult.stdout).toMatch(/Harness: NEEDS ATTENTION/);
  });

  it("11 does not leak process.exitCode into the parent test process", () => {
    const before = process.exitCode;
    process.exitCode = undefined;
    const ws = copyFixture();
    runCheck(ws, "hard");
    // Subprocess isolation: parent exitCode unchanged.
    expect(process.exitCode === undefined || process.exitCode === before).toBe(true);
    process.exitCode = before;
  });
});

describe("graph:check Product Graph capability (fail-before-scan)", () => {
  it("12 Product Graph capability error remains fail-before-scan", async () => {
    const { runGraphCheckCli, GRAPH_CHECK_PRODUCT_GRAPH_CAPABILITY_ERROR } = await import("./graphCheck.js");
    await expect(
      runGraphCheckCli([
        "--workspace",
        sourcebriefFixture,
        "--product-graph-id",
        "default",
        "--json",
      ])
    ).rejects.toThrow(GRAPH_CHECK_PRODUCT_GRAPH_CAPABILITY_ERROR);
  });
});
