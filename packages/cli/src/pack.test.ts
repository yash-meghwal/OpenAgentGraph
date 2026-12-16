import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it, vi } from "vitest";
import { OAG_CLI_COMMANDS, renderOagCliHelp, resolveOagCliEntry } from "./oagCli.js";


vi.setConfig({ testTimeout: 240_000 });

function spawnNode(args: string[], cwd: string) {
  const childEnv = { ...process.env };
  delete childEnv.VITEST;
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    env: childEnv,
    maxBuffer: 16 * 1024 * 1024,
  });
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "../..");

function resolveNpmSpawnArgs(args: string[], cwd: string) {
  if (process.platform === "win32") {
    const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return { command: process.execPath, args: [npmCli, ...args], cwd };
  }
  return { command: "npm", args, cwd };
}

function runNpm(args: string[], cwd: string) {
  const target = resolveNpmSpawnArgs(args, cwd);
  return spawnSync(target.command, target.args, { cwd: target.cwd, encoding: "utf8" });
}

const FORBIDDEN_LS = [
  "@openagentgraph/backend",
  "fastify",
  "hono",
  "@modelcontextprotocol/sdk",
  "openai",
  "better-sqlite3",
  "drizzle-orm",
];

describe("@openagentgraph/cli packaging", () => {
  it("lists only intended publish files in npm pack dry-run", () => {
    const result = runNpm(["pack", "--dry-run", "--json"], packageRoot);
    expect(result.status).toBe(0);
    const payload = JSON.parse(result.stdout) as Array<{ files: Array<{ path: string }> }>;
    const packedPaths = payload[0]?.files.map((file) => file.path.replace(/\\/g, "/")) ?? [];
    expect(packedPaths.some((p) => p.startsWith("dist/"))).toBe(true);
    // Must not ship monorepo backend sources; transitional dist/backendCli.js name is OK.
    expect(packedPaths.some((p) => p.includes("packages/backend") || p.endsWith("node_modules/@openagentgraph/backend"))).toBe(false);
  });

  it("renders help for supported commands", () => {
    const help = renderOagCliHelp();
    for (const command of OAG_CLI_COMMANDS) {
      expect(help).toContain(command);
    }
  });

  it("smoke-tests oag --help after build", () => {
    const result = spawnNode([path.join(packageRoot, "dist", "bin.js"), "--help"], packageRoot);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("graph:export");
  });

  it("clean-pack installs without backend and runs offline commands", { timeout: 240_000 }, () => {
    // Ensure packages are built before packing.
    expect(runNpm(["run", "build"], path.join(repoRoot, "packages", "shared")).status).toBe(0);
    expect(runNpm(["run", "build"], path.join(repoRoot, "packages", "kernel")).status).toBe(0);
    expect(runNpm(["run", "build"], packageRoot).status).toBe(0);

    const packResult = runNpm(["pack", "--pack-destination", os.tmpdir(), "--json"], packageRoot);
    expect(packResult.status).toBe(0);
    const tarball = path.join(os.tmpdir(), (JSON.parse(packResult.stdout) as Array<{ filename: string }>)[0]!.filename);

    const sharedPack = runNpm(["pack", "--pack-destination", os.tmpdir(), "--json"], path.join(repoRoot, "packages", "shared"));
    const kernelPack = runNpm(["pack", "--pack-destination", os.tmpdir(), "--json"], path.join(repoRoot, "packages", "kernel"));
    expect(sharedPack.status).toBe(0);
    expect(kernelPack.status).toBe(0);
    const sharedTarball = path.join(os.tmpdir(), (JSON.parse(sharedPack.stdout) as Array<{ filename: string }>)[0]!.filename);
    const kernelTarball = path.join(os.tmpdir(), (JSON.parse(kernelPack.stdout) as Array<{ filename: string }>)[0]!.filename);

    const installDir = fs.mkdtempSync(path.join(os.tmpdir(), "oag-cli-clean-"));
    // Decisive clean install: shared + kernel + cli ONLY (no backend tarball).
    const installResult = runNpm(["install", "--no-save", tarball, sharedTarball, kernelTarball], installDir);
    expect(installResult.status, installResult.stderr || installResult.stdout).toBe(0);

    const lsResult = runNpm(["ls", "--omit=dev", "--all", "--json"], installDir);
    expect(lsResult.status).toBe(0);
    const lsJson = lsResult.stdout;
    for (const forbidden of FORBIDDEN_LS) {
      expect(lsJson, `clean install must not contain ${forbidden}`).not.toContain(`"${forbidden}"`);
    }

    const oagBin = path.join(installDir, "node_modules", "@openagentgraph", "cli", "dist", "bin.js");
    expect(fs.existsSync(oagBin)).toBe(true);

    const helpResult = spawnNode([oagBin, "--help"], installDir);
    expect(helpResult.status).toBe(0);
    expect(helpResult.stdout).toContain("graph:path");

    const versionResult = spawnNode([oagBin, "--version"], installDir);
    expect(versionResult.status).toBe(0);
    expect(versionResult.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    // Every advertised command has a packaged kernel entrypoint.
    for (const command of OAG_CLI_COMMANDS) {
      const entry = path.join(
        installDir,
        "node_modules",
        "@openagentgraph",
        "kernel",
        "dist",
        "cli",
        {
          doctor: "doctor.js",
          dogfood: "dogfood.js",
          "graph:export": "graphExport.js",
          "graph:query": "graphQuery.js",
          "graph:path": "graphPath.js",
          "graph:explain": "graphExplain.js",
          "graph:check": "graphCheck.js",
          "graph:docs:check": "graphDocsCheck.js",
          "graph:context": "graphContext.js",
          "graph:scorecard": "graphScorecard.js",
          "graph:learn": "graphLearn.js",
          "graph:retrieve": "graphRetrieve.js",
          "graph:update": "graphUpdate.js",
        }[command]!
      );
      expect(fs.existsSync(entry), command).toBe(true);
    }

    const fixtureRoot = path.join(repoRoot, "tests", "fixtures", "graph", "fixture-empty");

    const exportResult = spawnNode(
      [oagBin, "graph:export", "--workspace", fixtureRoot, "--offline-only"],
      installDir
    );
    expect(exportResult.status, `${exportResult.stdout}\n${exportResult.stderr}`).toBe(0);
    expect(`${exportResult.stdout ?? ""}${exportResult.stderr ?? ""}`).toMatch(/Workspace:|Nodes:/);
    expect(`${exportResult.stdout}${exportResult.stderr}`).toMatch(/offline-only/i);
    expect(`${exportResult.stdout}${exportResult.stderr}`).not.toMatch(/listening on|server started/i);

    const doctorResult = spawnNode([oagBin, "doctor", "--workspace", fixtureRoot, "--json"], installDir);
    expect(doctorResult.status, `${doctorResult.stdout}\n${doctorResult.stderr}`).toBe(0);
    const doctorPayload = JSON.parse(doctorResult.stdout) as {
      ok: boolean;
      providerKey: { requiredForGraphCommands: boolean };
    };
    expect(doctorPayload.ok).toBe(true);
    expect(doctorPayload.providerKey.requiredForGraphCommands).toBe(false);

    const contextResult = spawnNode(
      [oagBin, "graph:context", "--workspace", fixtureRoot, "--goal", "orient me", "--json"],
      installDir
    );
    expect(contextResult.status, `${contextResult.stdout}\n${contextResult.stderr}`).toBe(0);

    const checkResult = spawnNode(
      [oagBin, "graph:check", "--workspace", fixtureRoot, "--mode", "warn", "--json"],
      installDir
    );
    expect(checkResult.status, `${checkResult.stdout}\n${checkResult.stderr}`).toBe(0);

    const dogfoodResult = spawnNode(
      [oagBin, "dogfood", "--workspace", fixtureRoot, "--no-export", "--json"],
      installDir
    );
    expect(dogfoodResult.status, `${dogfoodResult.stdout}\n${dogfoodResult.stderr}`).toBe(0);
    const dogfoodPayload = JSON.parse(dogfoodResult.stdout) as {
      status: string;
      mode?: string;
      productGraphApplied?: boolean;
      databaseUsed?: boolean;
      artifactWritten?: boolean;
      outputPath?: string;
    };
    expect(dogfoodPayload.status).toBe("dogfood_complete");
    expect(dogfoodPayload.mode).toBe("offline_static");
    expect(dogfoodPayload.productGraphApplied).toBe(false);
    expect(dogfoodPayload.databaseUsed).toBe(false);
    expect(dogfoodPayload.artifactWritten).toBe(false);
    expect(dogfoodPayload.outputPath).toBeUndefined();

    // Monorepo resolveOagCliEntry still works in-workspace.
    for (const command of OAG_CLI_COMMANDS) {
      const entry = resolveOagCliEntry(command);
      expect(entry && fs.existsSync(entry)).toBe(true);
    }
  });
});
