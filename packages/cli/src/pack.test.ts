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
const releaseVersion = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;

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
  it("keeps workspace versions and internal dependency pins in sync with the lockfile", () => {
    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
    expect(lock.version).toBe(releaseVersion);
    const workspaces = fs.readdirSync(path.join(repoRoot, "packages"))
      .map(name => `packages/${name}`)
      .filter(dir => fs.existsSync(path.join(repoRoot, dir, "package.json")));
    for (const dir of ["", ...workspaces]) {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, dir, "package.json"), "utf8"));
      expect(pkg.version, pkg.name).toBe(releaseVersion);
      expect(lock.packages[dir]?.version, pkg.name).toBe(releaseVersion);
      for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
        if (!name.startsWith("@openagentgraph/")) continue;
        expect(version, `${pkg.name} -> ${name}`).toBe(releaseVersion);
        expect(lock.packages[dir].dependencies[name]).toBe(releaseVersion);
      }
    }
  });

  it("lists only intended publish files in npm pack dry-run", () => {
    const result = runNpm(["pack", "--dry-run", "--json"], packageRoot);
    expect(result.status, result.stderr || result.stdout).toBe(0);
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

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "oag-cli-clean-"));
    const packages = ["shared", "kernel", "cli"];
    const tarballs = packages.map(name => {
      const result = runNpm(["pack", "--pack-destination", temp, "--json"], path.join(repoRoot, "packages", name));
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const [pack] = JSON.parse(result.stdout);
      expect(pack.name).toBe(`@openagentgraph/${name}`);
      expect(pack.version).toBe(releaseVersion);
      for (const file of pack.files) {
        expect(file.path).toMatch(/^(?:package\.json|README\.md|LICENSE(?:\.md)?|dist\/.+\.(?:js|d\.ts))$/);
        expect(file.path).not.toMatch(/\.test\.(js|d\.ts)$/);
      }
      return path.join(temp, pack.filename);
    });

    const installDir = path.join(temp, "consumer");
    fs.mkdirSync(installDir);
    fs.writeFileSync(path.join(installDir, "package.json"), '{"private":true}\n');
    // Decisive clean install: shared + kernel + cli ONLY (no backend tarball).
    const installResult = runNpm(["install", "--no-save", "--no-audit", "--no-fund", ...tarballs], installDir);
    expect(installResult.status, installResult.stderr || installResult.stdout).toBe(0);
    for (const name of packages) {
      const dir = path.join(installDir, "node_modules", "@openagentgraph", name);
      expect(fs.lstatSync(dir).isSymbolicLink()).toBe(false);
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      expect(pkg.name).toBe(`@openagentgraph/${name}`);
      expect(pkg.version).toBe(releaseVersion);
    }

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
    expect(versionResult.stdout.trim()).toBe(releaseVersion);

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

    const fixtureRoot = path.join(temp, "fixture");
    fs.mkdirSync(fixtureRoot);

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

    // Grow the empty fixture and verify the installed CLI reads the newly saved graph.
    fs.writeFileSync(path.join(fixtureRoot, "invoice.ts"), "export const totalInvoice = () => 42;\n");
    function updateGraph() {
      const result = spawnNode([oagBin, "graph:update", "--workspace", fixtureRoot, "--report", "--json"], installDir);
      expect(result.status, result.stderr || result.stdout).toBe(0);
      return JSON.parse(result.stdout);
    }
    const savedNodes = () => JSON.parse(fs.readFileSync(path.join(fixtureRoot, ".oag", "graph.json"), "utf8")).nodes;
    // Switching scanner profiles can trigger a full scan before the file diff is computed.
    expect(updateGraph()).toMatchObject({ status: "graph_update_complete", mode: "full" });
    expect(savedNodes()).toContainEqual(expect.objectContaining({ kind: "code_file", path: "invoice.ts" }));

    const refreshed = spawnNode(
      [oagBin, "graph:context", "--workspace", fixtureRoot, "--goal", "totalInvoice", "--json"],
      installDir
    );
    expect(refreshed.status, refreshed.stderr || refreshed.stdout).toBe(0);
    const context = JSON.parse(refreshed.stdout);
    expect(context).toMatchObject({ status: "graph_context_ready", budget: 12_000, fromCache: true });
    expect(refreshed.stdout.trimEnd().length).toBeLessThanOrEqual(context.budget);
    expect(context.readFirstNodes).toContainEqual(expect.objectContaining({ path: "invoice.ts" }));

    // Within the same profile the added file must appear in both the plan and the saved graph.
    fs.writeFileSync(path.join(fixtureRoot, "refund.ts"), "export const refundInvoice = () => 0;\n");
    expect(updateGraph()).toMatchObject({ status: "graph_update_complete", added: ["refund.ts"] });
    expect(savedNodes()).toContainEqual(expect.objectContaining({ kind: "code_file", path: "refund.ts" }));

    // Monorepo resolveOagCliEntry still works in-workspace.
    for (const command of OAG_CLI_COMMANDS) {
      const entry = resolveOagCliEntry(command);
      expect(entry && fs.existsSync(entry)).toBe(true);
    }
  });
});
