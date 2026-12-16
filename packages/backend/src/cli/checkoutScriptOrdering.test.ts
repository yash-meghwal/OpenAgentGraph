/**
 * Checkout entry-point ordering.
 *
 * Supported monorepo scripts that load backend/kernel build output must rebuild
 * shared -> kernel -> consuming package before launching the payload, and must
 * stop without launching anything when a step fails (no fallback to old dist).
 *
 * Each real package.json script string is executed through the platform shell
 * (as npm does) with every build step and the final payload replaced by a
 * harmless Node sentinel. This exercises the actual `&&` ordering and
 * short-circuit semantics without running npm, tsc, dotnet, or product code.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runRoslynHelperBuildCli } from "./buildRoslynHelperOptional.js";

vi.setConfig({ testTimeout: 180_000 });

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(backendRoot, "../..");

function readScripts(packageJsonPath: string): Record<string, string> {
  return (JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { scripts: Record<string, string> }).scripts;
}

const rootScripts = readScripts(path.join(repoRoot, "package.json"));
const backendScripts = readScripts(path.join(backendRoot, "package.json"));

const BACKEND_STEPS = ["build:shared", "build:kernel", "build:backend"];

/** Root scripts whose final command loads backend/kernel output; payloads must stay unchanged. */
const KERNEL_BACKED_ROOT_SCRIPTS: Record<string, { steps: string[]; payload: string }> = {
  "gate:check": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/gate.js" },
  "handoff:print": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/handoff.js" },
  "handoff:write": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/handoff.js --output GRAPH_REPORT.md" },
  dogfood: { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/dogfood.js" },
  "verify:graph": {
    steps: ["build:shared", "build:kernel", "prepare:roslyn-helper-optional", "build:backend"],
    payload: "node packages/backend/dist/cli/verifyGraph.js",
  },
  "graph:query": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphQuery.js" },
  "graph:path": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphPath.js" },
  "graph:explain": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphExplain.js" },
  "graph:export": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphExport.js" },
  "graph:lens": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphLens.js" },
  "graph:check": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphCheck.js" },
  "graph:docs:check": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphDocsCheck.js" },
  "graph:update": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphUpdate.js" },
  "graph:benchmark:update": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphBenchmarkUpdate.js" },
  "graph:benchmark:external": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphBenchmarkExternal.js" },
  "graph:context": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphContext.js" },
  "graph:retrieve": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphRetrieve.js" },
  "graph:scorecard": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphScorecard.js" },
  "graph:learn": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/graphLearn.js" },
  "oag:wrap": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/cli/oagWrap.js" },
  "oag:mcp": { steps: BACKEND_STEPS, payload: "node packages/backend/dist/mcp/server.js" },
  "graph:smoke:workspace": { steps: BACKEND_STEPS, payload: "node packages/backend/scripts/graph-npm-smoke.mjs" },
  dev: {
    steps: ["build:shared", "build:kernel"],
    payload: 'concurrently "npm run dev --workspace=packages/backend" "npm run dev --workspace=packages/frontend"',
  },
  "electron:dev": {
    steps: ["build:shared", "build:kernel", "build:electron"],
    payload:
      'concurrently "npm run dev --workspace=packages/backend" "npm run dev --workspace=packages/frontend" "npm run dev --workspace=packages/electron"',
  },
};

const BUILD_STEP = /^npm run build --workspace=packages\/([\w-]+)(?: --silent)?$/;
const ROSLYN_OPTIONAL_STEP = /^npm run build:roslyn-helper:optional --workspace=packages\/backend(?: --silent)?$/;

const SENTINEL_SOURCE = `
import fs from "node:fs";
const [, , kind, label, ...rest] = process.argv;
const log = process.env.OAG_SENTINEL_LOG;
const state = process.env.OAG_SENTINEL_STATE;
const seen = fs.existsSync(log)
  ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];
const id = kind + ":" + label;
if (id === "build:kernel") fs.writeFileSync(state, "fresh");
fs.appendFileSync(log, JSON.stringify({
  id,
  args: rest,
  seenBefore: seen.map((entry) => entry.id),
  kernelOutput: fs.readFileSync(state, "utf8"),
}) + "\\n");
if (process.env.OAG_SENTINEL_FAIL === id) process.exit(7);
if (kind === "payload") process.exit(Number(process.env.OAG_SENTINEL_PAYLOAD_EXIT || "0"));
`;

interface SentinelEvent {
  id: string;
  args: string[];
  seenBefore: string[];
  kernelOutput: string;
}

let sandboxDir = "";
let sentinelPath = "";

beforeAll(() => {
  // Owned temp directory with spaces in its name to exercise Windows quoting.
  sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "oag checkout order "));
  sentinelPath = path.join(sandboxDir, "sentinel step.mjs");
  fs.writeFileSync(sentinelPath, SENTINEL_SOURCE, "utf8");
});

afterAll(() => {
  if (sandboxDir) fs.rmSync(sandboxDir, { recursive: true, force: true });
});

function sentinelCommand(kind: string, label: string) {
  return `"${process.execPath}" "${sentinelPath}" ${kind} ${label}`;
}

/**
 * Replace every step of a real script with sentinels. Throws on any step it does
 * not recognize so no real command can ever be executed by these tests.
 */
function toSentinelChain(script: string) {
  const segments = script.split(" && ").map((segment) => segment.trim());
  const steps: string[] = [];
  const commands = segments.map((segment, index) => {
    const build = BUILD_STEP.exec(segment);
    if (build) {
      steps.push(`build:${build[1]}`);
      return sentinelCommand("build", build[1]!);
    }
    if (ROSLYN_OPTIONAL_STEP.test(segment)) {
      steps.push("prepare:roslyn-helper-optional");
      return sentinelCommand("prepare", "roslyn-helper-optional");
    }
    if (index !== segments.length - 1) {
      throw new Error(`Unrecognized non-final step in script: ${segment}`);
    }
    return sentinelCommand("payload", "final");
  });
  return { chain: commands.join(" && "), steps, payload: segments[segments.length - 1]! };
}

function runChain(
  chain: string,
  options: { cwd: string; forwardedArgs?: string; fail?: string; payloadExit?: number }
): { result: SpawnSyncReturns<string>; events: SentinelEvent[] } {
  const runDir = fs.mkdtempSync(path.join(sandboxDir, "run "));
  const log = path.join(runDir, "events.jsonl");
  const state = path.join(runDir, "kernel-output.txt");
  // Pre-existing old kernel output that a correct chain must replace before launch.
  fs.writeFileSync(state, "stale");
  const command = options.forwardedArgs ? `${chain} ${options.forwardedArgs}` : chain;
  const result = spawnSync(command, {
    cwd: options.cwd,
    shell: true,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      OAG_SENTINEL_LOG: log,
      OAG_SENTINEL_STATE: state,
      OAG_SENTINEL_FAIL: options.fail ?? "",
      OAG_SENTINEL_PAYLOAD_EXIT: String(options.payloadExit ?? 0),
    },
  });
  const events = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as SentinelEvent)
    : [];
  return { result, events };
}

describe("root checkout scripts rebuild kernel before loading its output", () => {
  for (const [name, expected] of Object.entries(KERNEL_BACKED_ROOT_SCRIPTS)) {
    it(`${name}: shared -> kernel -> consumer, then unchanged payload`, () => {
      const script = rootScripts[name];
      expect(script, `root script ${name} exists`).toBeTypeOf("string");
      const { chain, steps, payload } = toSentinelChain(script!);
      expect(payload).toBe(expected.payload);
      expect(steps).toEqual(expected.steps);

      const { result, events } = runChain(chain, { cwd: repoRoot });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(events.map((event) => event.id)).toEqual([...expected.steps, "payload:final"]);
      const launch = events[events.length - 1]!;
      expect(launch.seenBefore).toEqual(expected.steps);
      expect(launch.kernelOutput).toBe("fresh");
    });

    it(`${name}: a failed preparation step stops the chain without launching`, () => {
      const { chain, steps } = toSentinelChain(rootScripts[name]!);
      for (const failing of steps) {
        const { result, events } = runChain(chain, { cwd: repoRoot, fail: failing });
        expect(result.status, `exit after ${failing} fails`).not.toBe(0);
        const ids = events.map((event) => event.id);
        expect(ids).not.toContain("payload:final");
        expect(ids[ids.length - 1]).toBe(failing);
      }
    });
  }

  it("forwards appended CLI arguments (including spaces) only to the payload and propagates its exit status", () => {
    const { chain, steps } = toSentinelChain(rootScripts["graph:context"]!);
    const workspace = path.join(sandboxDir, "work space", "my app");
    const { result, events } = runChain(chain, {
      cwd: repoRoot,
      forwardedArgs: `--workspace "${workspace}" --goal "fix auth bug" --json`,
      payloadExit: 3,
    });
    expect(result.status).toBe(3);
    for (const event of events.filter((entry) => entry.id !== "payload:final")) {
      expect(event.args).toEqual([]);
    }
    expect(events.map((event) => event.id)).toEqual([...steps, "payload:final"]);
    expect(events[events.length - 1]!.args).toEqual(["--workspace", workspace, "--goal", "fix auth bug", "--json"]);
  });
});

describe("explicit Roslyn helper setup uses the contained wrapper source", () => {
  const WRAPPER_GUARD = /\/(?:src|dist)\/cli\/buildRoslynHelperOptional\.(?:ts|js)$/;

  function toTsxSentinel(script: string) {
    const [runner, ...rest] = script.split(" ");
    expect(runner).toBe("tsx");
    return `${sentinelCommand("payload", "tsx")} ${rest.join(" ")}`;
  }

  it("strict and optional scripts both run src/cli/buildRoslynHelperOptional.ts through tsx", () => {
    expect(backendScripts["build:roslyn-helper"]).toBe("tsx src/cli/buildRoslynHelperOptional.ts --strict");
    expect(backendScripts["build:roslyn-helper:optional"]).toBe("tsx src/cli/buildRoslynHelperOptional.ts");
  });

  it("strict setup reaches the wrapper source (not dist) with --strict and forwarded --restore", () => {
    // npm runs workspace scripts with the package directory as cwd.
    const { result, events } = runChain(toTsxSentinel(backendScripts["build:roslyn-helper"]!), {
      cwd: backendRoot,
      forwardedArgs: "--restore",
    });
    expect(result.status).toBe(0);
    expect(events).toHaveLength(1);
    const [target, ...flags] = events[0]!.args;
    const resolved = path.resolve(backendRoot, target!);
    expect(fs.existsSync(resolved)).toBe(true);
    expect(path.relative(backendRoot, resolved).replace(/\\/g, "/")).toBe("src/cli/buildRoslynHelperOptional.ts");
    expect(WRAPPER_GUARD.test(resolved.replace(/\\/g, "/"))).toBe(true);
    expect(flags).toEqual(["--strict", "--restore"]);

    // The recorded flags drive the contained wrapper (mocked spawn; no dotnet runs).
    const spawn = vi.fn()
      .mockReturnValueOnce({ status: 0, stdout: "8.0.100\n", stderr: "", error: undefined })
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "", error: undefined })
      .mockReturnValueOnce({ status: 0, stdout: "", stderr: "", error: undefined });
    const exitCode = runRoslynHelperBuildCli(flags, { backendRoot, spawn, warn: () => {}, error: () => {} });
    expect(exitCode).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn.mock.calls[0]?.[1]).toEqual(["--version"]);
    expect(spawn.mock.calls[1]?.[1]).toEqual(expect.arrayContaining(["restore"]));
    expect(spawn.mock.calls[2]?.[1]).toEqual(expect.arrayContaining(["build", "--no-restore"]));
    for (const call of spawn.mock.calls) {
      expect(call[2]?.env?.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    }
  });

  it("keeps strict-fails versus optional-skips outcomes when the SDK is unavailable", () => {
    const unavailable = () => vi.fn().mockReturnValue({ status: null, stdout: "", stderr: "", error: new Error("spawn dotnet ENOENT") });
    const strictSpawn = unavailable();
    expect(runRoslynHelperBuildCli(["--strict"], { backendRoot, spawn: strictSpawn, warn: () => {}, error: () => {} })).toBe(1);
    const optionalSpawn = unavailable();
    expect(runRoslynHelperBuildCli([], { backendRoot, spawn: optionalSpawn, warn: () => {}, error: () => {} })).toBe(0);
    expect(strictSpawn).toHaveBeenCalledTimes(1);
    expect(optionalSpawn).toHaveBeenCalledTimes(1);
  });
});

describe("documented manual checkout sequences build kernel before backend", () => {
  const DOCS = ["README.md", "docs/examples/README.md"];
  for (const doc of DOCS) {
    it(`${doc} never builds backend without first building kernel`, () => {
      const text = fs.readFileSync(path.join(repoRoot, doc), "utf8");
      const backendBuild = "npm run build --workspace=packages/backend";
      let index = text.indexOf(backendBuild);
      while (index !== -1) {
        const window = text.slice(Math.max(0, index - 400), index);
        const kernelAt = window.lastIndexOf("npm run build --workspace=packages/kernel");
        const sharedAt = window.lastIndexOf("npm run build --workspace=packages/shared");
        expect(kernelAt, `${doc}: kernel build precedes backend build near offset ${index}`).toBeGreaterThanOrEqual(0);
        expect(kernelAt).toBeGreaterThan(sharedAt);
        index = text.indexOf(backendBuild, index + backendBuild.length);
      }
    });
  }
});
