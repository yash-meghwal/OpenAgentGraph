import { EventEmitter } from "events";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, lstatMock, accessMock, runAnalyzerHelperMock, guardThrow } = vi.hoisted(() => {
  const guardThrow = (operation: string) => () => {
    throw new Error(`Guard triggered: unexpected external operation '${operation}' in semantic origin test.`);
  };
  return {
    spawnMock: vi.fn(),
    lstatMock: vi.fn(),
    accessMock: vi.fn(),
    runAnalyzerHelperMock: vi.fn(),
    guardThrow,
  };
});

vi.mock("child_process", () => ({
  spawn: spawnMock,
  execFile: guardThrow("child_process.execFile"),
  execFileSync: guardThrow("child_process.execFileSync"),
  exec: guardThrow("child_process.exec"),
  execSync: guardThrow("child_process.execSync"),
  fork: guardThrow("child_process.fork"),
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
  execFile: guardThrow("node:child_process.execFile"),
  execFileSync: guardThrow("node:child_process.execFileSync"),
  exec: guardThrow("node:child_process.exec"),
  execSync: guardThrow("node:child_process.execSync"),
  fork: guardThrow("node:child_process.fork"),
}));

vi.mock("fs/promises", () => ({
  default: {
    lstat: lstatMock,
    access: accessMock,
  },
}));

vi.mock("node:fs/promises", () => ({
  default: {
    lstat: lstatMock,
    access: accessMock,
  },
}));

vi.mock("./analyzerHelperRunner.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./analyzerHelperRunner.js")>();
  return {
    ...original,
    runAnalyzerHelper: runAnalyzerHelperMock,
  };
});

import { OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV } from "./roslynHelperPreparation.js";
import { runDotNetRoslynSemanticAnalysis } from "./dotnetRoslynSemantic.js";
import { GraphWorkflowTimingCollector } from "@openagentgraph/shared";

function mockDotnetVersionOnce(exitCode = 0, stderr = "") {
  spawnMock.mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    queueMicrotask(() => {
      if (stderr) child.stderr.emit("data", stderr);
      child.emit("close", exitCode);
    });
    return child;
  });
}

function createStandardScanInput(options: { timing?: GraphWorkflowTimingCollector } = {}) {
  return {
    workspaceRoot: "C:/test/workspace",
    solutionPath: "C:/test/workspace/App.sln",
    symbolLookup: {
      symbolsById: new Map(),
      symbolsByName: new Map(),
      symbolsByFile: new Map(),
      files: [],
    },
    knownNodeIds: new Set<string>(),
    scanId: "scan-1",
    scannedAt: new Date().toISOString(),
    stableId: (prefix: string, raw: string) => `${prefix}:${raw}`,
    compactMetadata: (v: unknown) => v as Record<string, string>,
    sourceRef: (p: string, l: number) => ({ kind: "code_scan" as const, label: "scan", path: p, line: l }),
    maxEdgeLabelLength: 100,
    ...(options.timing ? { workflowTiming: options.timing } : {}),
  };
}

describe("dotnet Roslyn semantic origin and execution wiring", () => {
  let incomingEnvSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    spawnMock.mockReset();
    lstatMock.mockReset();
    accessMock.mockReset();
    runAnalyzerHelperMock.mockReset();
    incomingEnvSnapshot = { ...process.env };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    expect(process.env).toEqual(incomingEnvSnapshot);
    vi.clearAllMocks();
  });

  it("untimed scan route passes autoBuild: false and produces zero semantic edges when unavailable", async () => {
    lstatMock.mockRejectedValue(new Error("ENOENT: helper not found"));

    const result = await runDotNetRoslynSemanticAnalysis(createStandardScanInput());

    // Zero Roslyn helper exec spawned
    expect(runAnalyzerHelperMock).not.toHaveBeenCalled();

    // Honest degradation: 0 edges, truthful fallback reason
    expect(result.edges).toEqual([]);
    expect(result.edgeCount).toBe(0);
    expect(result.unavailableReason).toContain("not found in owned installation path");
    expect(result.analyzer?.status).toBe("unavailable");
  });

  it("timed scan route passes autoBuild: false and measures roslyn_preparation", async () => {
    const timing = new GraphWorkflowTimingCollector();
    lstatMock.mockRejectedValue(new Error("ENOENT: helper not found"));

    await runDotNetRoslynSemanticAnalysis(createStandardScanInput({ timing }));

    expect(timing.buildReport().stages.some((s) => s.stage === "roslyn_preparation")).toBe(true);
    expect(runAnalyzerHelperMock).not.toHaveBeenCalled();
  });

  it("executes the exact prepared dllPath in dotnet exec when preparation succeeds", async () => {
    const customDll = path.resolve("C:/custom/RoslynHelper.dll");
    vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, customDll);

    lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
    mockDotnetVersionOnce(0);

    runAnalyzerHelperMock.mockResolvedValueOnce({
      ok: true,
      timedOut: false,
      durationMs: 10,
      stdout: JSON.stringify({
        status: "ok",
        edges: [],
        stats: { filesAnalyzed: 1 },
      }),
      stderr: "",
    });

    const result = await runDotNetRoslynSemanticAnalysis(createStandardScanInput());

    expect(runAnalyzerHelperMock).toHaveBeenCalledTimes(1);
    const runCall = runAnalyzerHelperMock.mock.calls[0]?.[0];
    expect(runCall.run.command).toEqual(["dotnet", "exec", customDll]);
    expect(result.succeeded).toBe(true);
  });

  it("holds SDK probe pending across override change, executes A, then selects B on next preparation", async () => {
    const pathA = path.resolve("C:/overrideA/RoslynHelper.dll");
    const pathB = path.resolve("C:/overrideB/RoslynHelper.dll");

    vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, pathA);

    lstatMock.mockImplementation(async (target: string) => {
      if (target === pathA || target === pathB) {
        return { isSymbolicLink: () => false, isFile: () => true };
      }
      throw new Error(`Path not found: ${target}`);
    });

    runAnalyzerHelperMock.mockResolvedValue({
      ok: true,
      timedOut: false,
      durationMs: 10,
      stdout: JSON.stringify({
        status: "ok",
        edges: [],
        stats: { filesAnalyzed: 1 },
      }),
      stderr: "",
    });

    // Hold the dotnet CLI probe pending
    let releaseProbe!: () => void;
    spawnMock.mockImplementationOnce(() => {
      const child = new EventEmitter() as EventEmitter & {
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      releaseProbe = () => {
        child.emit("close", 0);
      };
      return child;
    });

    // Start first semantic analysis with override A
    const analysisPromise = runDotNetRoslynSemanticAnalysis(createStandardScanInput());

    // Wait a tick to ensure preparation has started and is awaiting the pending probe
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Concurrently mutate override to pathB while probe is still pending
    vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, pathB);

    // Release the probe now
    releaseProbe();

    const resultA = await analysisPromise;
    expect(resultA.succeeded).toBe(true);
    expect(runAnalyzerHelperMock).toHaveBeenCalledTimes(1);
    expect(runAnalyzerHelperMock.mock.calls[0]?.[0]?.run?.command?.[2]).toBe(pathA);

    // Next preparation/invocation selects pathB
    mockDotnetVersionOnce(0);
    const resultB = await runDotNetRoslynSemanticAnalysis(createStandardScanInput());
    expect(resultB.succeeded).toBe(true);
    expect(runAnalyzerHelperMock).toHaveBeenCalledTimes(2);
    expect(runAnalyzerHelperMock.mock.calls[1]?.[0]?.run?.command?.[2]).toBe(pathB);

    // Restore environment before teardown
    vi.unstubAllEnvs();
  });
});
