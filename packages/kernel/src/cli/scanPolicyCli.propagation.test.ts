/**
 * CLI policy propagation for scorecard, learn, and doctor (Slice 3B correction).
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseGraphScorecardArgv } from "./graphScorecard.js";
import { parseScanPolicyFromArgv } from "../scanPolicy.js";

const temps: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("scorecard policy parsing", () => {
  it("accepts shared scan-policy flags and applies them to options.scanPolicy", () => {
    const options = parseGraphScorecardArgv([
      "--json",
      "--no-external",
      "--no-update",
      "--ignore-sources",
      "gitignore,oagignore,dockerignore",
      "--include",
      "vendor-src/**",
      "--include-nested-repositories",
    ]);
    expect(options.scanPolicy.ignoreSources).toContain("dockerignore");
    expect(options.scanPolicy.includes[0]?.pattern).toBe("vendor-src/**");
    expect(options.scanPolicy.includeNestedRepositories).toBe(true);
    expect(options.includeExternal).toBe(false);
  });

  it("rejects invalid ignore sources", () => {
    expect(() => parseGraphScorecardArgv(["--ignore-sources", "foo"])).toThrow(/Invalid --ignore-sources/);
  });

  it("rejects escaping includes", () => {
    expect(() => parseGraphScorecardArgv(["--include", "../escape"])).toThrow(/escapes workspace/);
  });
});

describe("learn policy parsing via shared parser composition", () => {
  it("parseScanPolicyFromArgv strips flags for remaining learn args", () => {
    const { policy, restArgv, errors } = parseScanPolicyFromArgv([
      "--workspace",
      "C:\\tmp\\ws",
      "--json",
      "--include",
      "src/**",
      "--exclude",
      "dist/**",
      "--refresh",
    ]);
    expect(errors).toEqual([]);
    expect(policy.includes[0]?.pattern).toBe("src/**");
    expect(policy.excludes[0]?.pattern).toBe("dist/**");
    expect(restArgv).toEqual(["--workspace", "C:\\tmp\\ws", "--json", "--refresh"]);
  });
});

describe("doctor reports scan policy without scanning", () => {
  it("runDoctorCli JSON includes scanPolicy + validation-only note", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "oag-doc-"));
    temps.push(workspace);
    fs.writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "x" }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runDoctorCli } = await import("./doctor.js");
    const result = await runDoctorCli([
      "--workspace",
      workspace,
      "--json",
      "--ignore-sources",
      "gitignore",
      "--include-nested-repositories",
    ]);
    logSpy.mockRestore();
    expect(result.scanPolicy).toBeTruthy();
    expect(result.scanPolicy.ignoreSources).toEqual(["gitignore"]);
    expect(result.scanPolicy.includeNestedRepositories).toBe(true);
    expect(result.scanPolicyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(String(result.scanPolicyNote)).toMatch(/does not perform a codebase scan/i);
  });

  it("rejects invalid doctor policy flags", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "oag-doc-bad-"));
    temps.push(workspace);
    const { runDoctorCli } = await import("./doctor.js");
    await expect(
      runDoctorCli(["--workspace", workspace, "--include", "../out"])
    ).rejects.toThrow(/escapes workspace/);
  });
});

describe("learn CLI propagates policy into load", () => {
  it("rejects invalid include on learn argv", async () => {
    const { runGraphLearnCli } = await import("./graphLearn.js");
    await expect(
      runGraphLearnCli(["--workspace", "C:\\tmp", "--include", "/abs/path"])
    ).rejects.toThrow(/absolute paths/);
  });
});
