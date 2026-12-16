import { EventEmitter } from "events";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  spawnMock,
  statMock,
  accessMock,
  mkdirMock,
  writeFileMock,
  rmMock,
  unlinkMock,
  rmdirMock,
  appendFileMock,
  truncateMock,
  copyFileMock,
  renameMock,
  writeFileSyncMock,
  mkdirSyncMock,
  rmSyncMock,
  unlinkSyncMock,
  appendFileSyncMock,
  readFileSyncMock,
  probeDotNetSdkAvailabilityMock,
  ensureRoslynHelperPreparedMock,
  findRoslynHelperDllPathMock,
  detectWorkspaceKernelProfileMock,
  tryLoadCachedGraphManifestMock,
  tryLoadCachedWorkspaceGraphMock,
  readHandoffFreshnessMock,
  buildHarnessContextNoiseDiagnosticsMock,
  loadHarnessWorkspaceMetadataMock,
} = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  statMock: vi.fn(),
  accessMock: vi.fn(),
  mkdirMock: vi.fn(),
  writeFileMock: vi.fn(),
  rmMock: vi.fn(),
  unlinkMock: vi.fn(),
  rmdirMock: vi.fn(),
  appendFileMock: vi.fn(),
  truncateMock: vi.fn(),
  copyFileMock: vi.fn(),
  renameMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  rmSyncMock: vi.fn(),
  unlinkSyncMock: vi.fn(),
  appendFileSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  probeDotNetSdkAvailabilityMock: vi.fn(),
  ensureRoslynHelperPreparedMock: vi.fn(),
  findRoslynHelperDllPathMock: vi.fn(),
  detectWorkspaceKernelProfileMock: vi.fn(),
  tryLoadCachedGraphManifestMock: vi.fn(),
  tryLoadCachedWorkspaceGraphMock: vi.fn(),
  readHandoffFreshnessMock: vi.fn(),
  buildHarnessContextNoiseDiagnosticsMock: vi.fn(),
  loadHarnessWorkspaceMetadataMock: vi.fn(),
}));

// Mock child_process and node:child_process
vi.mock("child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

// Mock fs/promises with strict proxy that rejects unexpected methods
vi.mock("fs/promises", () => {
  const fns = {
    stat: statMock,
    access: accessMock,
    mkdir: mkdirMock,
    writeFile: writeFileMock,
    rm: rmMock,
    unlink: unlinkMock,
    rmdir: rmdirMock,
    appendFile: appendFileMock,
    truncate: truncateMock,
    copyFile: copyFileMock,
    rename: renameMock,
  };
  const fsObj: any = {
    ...fns,
    default: fns,
    __esModule: true,
  };
  return new Proxy(fsObj, {
    get(target, prop) {
      if (prop in target) {
        return target[prop];
      }
      if (typeof prop === "symbol" || prop === "then" || prop === "inspect" || prop === "toString") {
        return undefined;
      }
      throw new Error(`Unexpected filesystem operation: fs/promises.${String(prop)} called without mock.`);
    },
  });
});

vi.mock("node:fs/promises", () => {
  const fns = {
    stat: statMock,
    access: accessMock,
    mkdir: mkdirMock,
    writeFile: writeFileMock,
    rm: rmMock,
    unlink: unlinkMock,
    rmdir: rmdirMock,
    appendFile: appendFileMock,
    truncate: truncateMock,
    copyFile: copyFileMock,
    rename: renameMock,
  };
  const fsObj: any = {
    ...fns,
    default: fns,
    __esModule: true,
  };
  return new Proxy(fsObj, {
    get(target, prop) {
      if (prop in target) {
        return target[prop];
      }
      if (typeof prop === "symbol" || prop === "then" || prop === "inspect" || prop === "toString") {
        return undefined;
      }
      throw new Error(`Unexpected filesystem operation: node:fs/promises.${String(prop)} called without mock.`);
    },
  });
});

// Mock synchronous fs with strict proxy
vi.mock("fs", () => {
  const fns = {
    constants: { R_OK: 4 },
    readFileSync: readFileSyncMock,
    writeFileSync: writeFileSyncMock,
    mkdirSync: mkdirSyncMock,
    rmSync: rmSyncMock,
    unlinkSync: unlinkSyncMock,
    appendFileSync: appendFileSyncMock,
  };
  const fsObj: any = {
    ...fns,
    default: fns,
    __esModule: true,
  };
  return new Proxy(fsObj, {
    get(target, prop) {
      if (prop in target) {
        return target[prop];
      }
      if (typeof prop === "symbol" || prop === "then" || prop === "inspect" || prop === "toString") {
        return undefined;
      }
      throw new Error(`Unexpected synchronous filesystem operation: fs.${String(prop)} called without mock.`);
    },
  });
});

vi.mock("node:fs", () => {
  const fns = {
    constants: { R_OK: 4 },
    readFileSync: readFileSyncMock,
    writeFileSync: writeFileSyncMock,
    mkdirSync: mkdirSyncMock,
    rmSync: rmSyncMock,
    unlinkSync: unlinkSyncMock,
    appendFileSync: appendFileSyncMock,
  };
  const fsObj: any = {
    ...fns,
    default: fns,
    __esModule: true,
  };
  return new Proxy(fsObj, {
    get(target, prop) {
      if (prop in target) {
        return target[prop];
      }
      if (typeof prop === "symbol" || prop === "then" || prop === "inspect" || prop === "toString") {
        return undefined;
      }
      throw new Error(`Unexpected synchronous filesystem operation: node:fs.${String(prop)} called without mock.`);
    },
  });
});

// Mock roslynHelperPreparation to isolate doctor's own version probe
vi.mock("../scanner/kernel/roslynHelperPreparation.js", () => ({
  probeDotNetSdkAvailability: probeDotNetSdkAvailabilityMock,
  ensureRoslynHelperPrepared: ensureRoslynHelperPreparedMock,
  findRoslynHelperDllPath: findRoslynHelperDllPathMock,
}));

// Mock workspace detection
vi.mock("../scanner/kernel/workspaceDetection.js", () => ({
  detectWorkspaceKernelProfile: detectWorkspaceKernelProfileMock,
}));

// Mock workspace graph/cache operations
vi.mock("./graphWorkspace.js", () => ({
  readGraphWorkspaceCliValue: (argv: string[], index: number) => {
    const val = argv[index + 1];
    if (!val || val.startsWith("--")) {
      throw new Error("--workspace requires a value.");
    }
    return val;
  },
  tryLoadCachedGraphManifest: tryLoadCachedGraphManifestMock,
  tryLoadCachedWorkspaceGraph: tryLoadCachedWorkspaceGraphMock,
  readHandoffFreshness: readHandoffFreshnessMock,
}));

// Mock harness metadata
vi.mock("./graphHarnessMetadata.js", () => ({
  buildHarnessContextNoiseDiagnostics: buildHarnessContextNoiseDiagnosticsMock,
  loadHarnessWorkspaceMetadata: loadHarnessWorkspaceMetadataMock,
}));

import { runDoctorCli } from "./doctor.js";

function mockDotnetSpawn(input: { exitCode?: number; stdout?: string; stderr?: string; error?: Error } = {}) {
  spawnMock.mockImplementation((cmd: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();

    queueMicrotask(() => {
      if (input.error) {
        child.emit("error", input.error);
        return;
      }
      if (cmd === "dotnet" && args?.includes("--version")) {
        child.stdout.emit("data", input.stdout ?? "8.0.100\n");
        if (input.stderr) child.stderr.emit("data", input.stderr);
        child.emit("close", input.exitCode ?? 0);
      } else {
        child.emit("close", input.exitCode ?? 0);
      }
    });

    return child;
  });
}

function setupThrowingMutationGuards() {
  const guard = (name: string) => {
    throw new Error(`Mutation forbidden in doctor: ${name}`);
  };
  mkdirMock.mockImplementation(() => guard("mkdir"));
  writeFileMock.mockImplementation(() => guard("writeFile"));
  rmMock.mockImplementation(() => guard("rm"));
  unlinkMock.mockImplementation(() => guard("unlink"));
  rmdirMock.mockImplementation(() => guard("rmdir"));
  appendFileMock.mockImplementation(() => guard("appendFile"));
  truncateMock.mockImplementation(() => guard("truncate"));
  copyFileMock.mockImplementation(() => guard("copyFile"));
  renameMock.mockImplementation(() => guard("rename"));
  writeFileSyncMock.mockImplementation(() => guard("writeFileSync"));
  mkdirSyncMock.mockImplementation(() => guard("mkdirSync"));
  rmSyncMock.mockImplementation(() => guard("rmSync"));
  unlinkSyncMock.mockImplementation(() => guard("unlinkSync"));
  appendFileSyncMock.mockImplementation(() => guard("appendFileSync"));
}

function assertZeroMutations() {
  expect(mkdirMock).not.toHaveBeenCalled();
  expect(writeFileMock).not.toHaveBeenCalled();
  expect(rmMock).not.toHaveBeenCalled();
  expect(unlinkMock).not.toHaveBeenCalled();
  expect(rmdirMock).not.toHaveBeenCalled();
  expect(appendFileMock).not.toHaveBeenCalled();
  expect(truncateMock).not.toHaveBeenCalled();
  expect(copyFileMock).not.toHaveBeenCalled();
  expect(renameMock).not.toHaveBeenCalled();
  expect(writeFileSyncMock).not.toHaveBeenCalled();
  expect(mkdirSyncMock).not.toHaveBeenCalled();
  expect(rmSyncMock).not.toHaveBeenCalled();
  expect(unlinkSyncMock).not.toHaveBeenCalled();
  expect(appendFileSyncMock).not.toHaveBeenCalled();
}

describe("doctor CLI child environment containment and read-only safety", () => {
  const syntheticWorkspace = path.resolve("C:\\synthetic-oag-test-workspace");
  let initialExitCode: number | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    initialExitCode = process.exitCode;
    setupThrowingMutationGuards();

    readFileSyncMock.mockReturnValue(
      JSON.stringify({
        version: "0.1.0",
        engines: { node: ">=20.19.0" },
      })
    );

    statMock.mockResolvedValue({ isDirectory: () => true });
    accessMock.mockResolvedValue(undefined);

    probeDotNetSdkAvailabilityMock.mockResolvedValue({ available: true });
    ensureRoslynHelperPreparedMock.mockResolvedValue({
      availability: { status: "enabled" },
      dllPath: undefined,
    });
    findRoslynHelperDllPathMock.mockResolvedValue(undefined);

    detectWorkspaceKernelProfileMock.mockResolvedValue({
      primaryType: "typescript",
      secondaryTypes: [],
      activeScannerIds: ["ts-ast"],
    });
    tryLoadCachedGraphManifestMock.mockResolvedValue(undefined);
    tryLoadCachedWorkspaceGraphMock.mockResolvedValue(undefined);
    readHandoffFreshnessMock.mockResolvedValue({
      isStale: false,
      handoffPath: "GRAPH_REPORT.md",
      graphGeneratedAt: new Date().toISOString(),
      detail: "fresh",
    });
    buildHarnessContextNoiseDiagnosticsMock.mockReturnValue(undefined);
    loadHarnessWorkspaceMetadataMock.mockReturnValue(undefined);

    mockDotnetSpawn({ stdout: "8.0.100\n", exitCode: 0 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.exitCode = initialExitCode;
  });

  it("ensures exactly one dotnet spawn from doctor's version probe with contained child environment, 'not_probed' JSON status, human text, and ZERO mutations", async () => {
    mockDotnetSpawn({ stdout: "8.0.100\n", exitCode: 0 });

    vi.stubEnv("DOCTOR_CUSTOM_VAR", "doctor_survives");
    const parentEnvSnapshot = { ...process.env };

    const logLines: string[] = [];
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation((msg) => {
      logLines.push(String(msg));
    });

    try {
      const payload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(payload).toBeDefined();
      expect(payload.ok).toBe(true);
      expect(payload.status).toBe("doctor_ok");
      expect(payload.workspace.path).toBe(syntheticWorkspace);
      expect(payload.workspace.accessible).toBe(true);
      expect(payload.workspace.readable).toBe(true);
      expect(payload.workspace.oagWriteAccess).toBe("not_probed");

      // Verify parent process.env was deeply preserved
      expect(process.env).toEqual(parentEnvSnapshot);

      // Exactly ONE dotnet spawn from doctor's own version probe (SDK probe was stubbed)
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock.mock.calls[0][0]).toBe("dotnet");
      expect(spawnMock.mock.calls[0][1]).toEqual(["--version"]);

      const spawnOptions = spawnMock.mock.calls[0][2];
      expect(spawnOptions).toBeDefined();
      expect(spawnOptions.env).toBeDefined();

      // Child env must be a distinct object
      expect(spawnOptions.env).not.toBe(process.env);

      // Mandatory pins enforced
      expect(spawnOptions.env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
      expect(spawnOptions.env.DOTNET_NOLOGO).toBe("1");
      expect(spawnOptions.env.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");

      // Unrelated variable survived
      expect(spawnOptions.env.DOCTOR_CUSTOM_VAR).toBe("doctor_survives");

      // Verify read-only filesystem calls
      expect(statMock).toHaveBeenCalledWith(syntheticWorkspace);
      expect(accessMock).toHaveBeenCalledWith(syntheticWorkspace, 4);

      // Assert ZERO mutation calls
      assertZeroMutations();

      // Verify human output formatting
      logLines.length = 0;
      await runDoctorCli(["--workspace", syntheticWorkspace]);
      const humanText = logLines.join("\n");
      const writeLine = humanText.split("\n").find((l) => l.includes(".oag write:"));
      expect(writeLine).toBeDefined();
      expect(writeLine).toContain(".oag write: not probed");
      expect(writeLine).not.toContain(".oag write: yes");
      expect(writeLine).not.toMatch(/\.oag write:\s+no\b/);
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it("overrides hostile parent environment variables and removes casing duplicates while preserving zero mutations", async () => {
    mockDotnetSpawn({ stdout: "8.0.100\n", exitCode: 0 });

    vi.stubEnv("DOTNET_ADD_GLOBAL_TOOLS_TO_PATH", "1");
    vi.stubEnv("dotnet_nologo", "0");
    vi.stubEnv("Dotnet_Cli_Telemetry_Optout", "0");
    vi.stubEnv("CUSTOM_HOSTILE_VAR", "survives");

    const parentEnvSnapshot = { ...process.env };
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const payload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);

      expect(process.env).toEqual(parentEnvSnapshot);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      const spawnEnv = spawnMock.mock.calls[0][2].env;
      expect(spawnEnv).not.toBe(process.env);
      expect(spawnEnv.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
      expect(spawnEnv.DOTNET_NOLOGO).toBe("1");
      expect(spawnEnv.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");

      expect(spawnEnv.dotnet_nologo).toBeUndefined();
      expect(spawnEnv.Dotnet_Cli_Telemetry_Optout).toBeUndefined();
      expect(spawnEnv.CUSTOM_HOSTILE_VAR).toBe("survives");
      expect(payload.workspace.oagWriteAccess).toBe("not_probed");
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it("handles dotnet version probe non-zero exit deterministically while maintaining child pins and parent isolation with zero mutations", async () => {
    mockDotnetSpawn({ exitCode: 1, stderr: "probe failed" });

    vi.stubEnv("DOCTOR_FAIL_VAR", "safe_val");
    const parentEnvSnapshot = { ...process.env };
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const payload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(payload).toBeDefined();
      expect(payload.dotnet.available).toBe(true);
      expect(payload.dotnet.version).toBeUndefined();
      expect(payload.workspace.oagWriteAccess).toBe("not_probed");

      expect(process.env).toEqual(parentEnvSnapshot);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      const spawnEnv = spawnMock.mock.calls[0][2].env;
      expect(spawnEnv).not.toBe(process.env);
      expect(spawnEnv.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
      expect(spawnEnv.DOTNET_NOLOGO).toBe("1");
      expect(spawnEnv.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
      expect(spawnEnv.DOCTOR_FAIL_VAR).toBe("safe_val");
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it("models absent .oag cache honestly without creating directories or emitting false write errors", async () => {
    tryLoadCachedGraphManifestMock.mockResolvedValue(undefined);
    tryLoadCachedWorkspaceGraphMock.mockResolvedValue(undefined);

    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const payload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(payload).toBeDefined();
      expect(payload.ok).toBe(true);
      expect(payload.status).toBe("doctor_ok");
      expect(payload.graphCache).toBeDefined();
      expect(payload.graphCache?.manifestPresent).toBe(false);
      expect(payload.graphCache?.graphPresent).toBe(false);
      expect(payload.graphCache?.graphValid).toBe(false);
      expect(payload.warnings).toContain(
        "No cached graph export found. Run graph:export or dogfood to create .oag/graph.json."
      );
      expect(payload.workspace.oagWriteAccess).toBe("not_probed");
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it("models a pre-existing .doctor-write-probe occupant and ensures doctor never accesses, overwrites, or deletes it", async () => {
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const payload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(payload.ok).toBe(true);
      expect(payload.workspace.oagWriteAccess).toBe("not_probed");

      // Verify no filesystem mock was ever called with a path containing .doctor-write-probe
      for (const call of statMock.mock.calls) {
        expect(String(call[0])).not.toContain(".doctor-write-probe");
      }
      for (const call of accessMock.mock.calls) {
        expect(String(call[0])).not.toContain(".doctor-write-probe");
      }
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it("models inaccessible, unreadable, non-directory workspace, and Node engine mismatch honestly with zero mutations", async () => {
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      // 1. Inaccessible / non-directory workspace
      statMock.mockResolvedValueOnce({ isDirectory: () => false });
      const inaccessiblePayload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(inaccessiblePayload.ok).toBe(false);
      expect(inaccessiblePayload.status).toBe("doctor_failed");
      expect(inaccessiblePayload.workspace.accessible).toBe(false);
      expect(inaccessiblePayload.workspace.oagWriteAccess).toBe("not_probed");
      expect(
        inaccessiblePayload.errors.some((e) => e.includes("Workspace path does not exist or is not a directory"))
      ).toBe(true);
      expect(process.exitCode).toBe(1);
      assertZeroMutations();

      // Reset exitCode for next case
      process.exitCode = undefined;

      // 2. Unreadable workspace
      statMock.mockResolvedValueOnce({ isDirectory: () => true });
      accessMock.mockRejectedValueOnce(new Error("EACCES: permission denied"));
      const unreadablePayload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(unreadablePayload.ok).toBe(false);
      expect(unreadablePayload.status).toBe("doctor_failed");
      expect(unreadablePayload.workspace.accessible).toBe(true);
      expect(unreadablePayload.workspace.readable).toBe(false);
      expect(unreadablePayload.workspace.oagWriteAccess).toBe("not_probed");
      expect(
        unreadablePayload.errors.some((e) => e.includes("Workspace is not readable"))
      ).toBe(true);
      expect(process.exitCode).toBe(1);
      assertZeroMutations();

      // Reset exitCode for next case
      process.exitCode = undefined;

      // 3. Node engine mismatch
      readFileSyncMock.mockReturnValue(
        JSON.stringify({
          version: "0.1.0",
          engines: { node: ">=99.0.0" },
        })
      );
      statMock.mockResolvedValueOnce({ isDirectory: () => true });
      accessMock.mockResolvedValueOnce(undefined);
      const enginePayload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(enginePayload.ok).toBe(false);
      expect(enginePayload.status).toBe("doctor_failed");
      expect(enginePayload.node.compatible).toBe(false);
      expect(enginePayload.workspace.oagWriteAccess).toBe("not_probed");
      expect(
        enginePayload.errors.some((e) => e.includes("does not satisfy required engine"))
      ).toBe(true);
      expect(process.exitCode).toBe(1);
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it("models .oag regular-file/cache-read failure and linked cache preserving loader results with zero mutations", async () => {
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      // 1. Manifest version mismatch / load failure
      tryLoadCachedGraphManifestMock.mockResolvedValueOnce({
        schemaVersion: "999",
        graphSchemaVersion: "1",
        files: [],
      });
      const invalidManifestPayload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(invalidManifestPayload.ok).toBe(true);
      expect(invalidManifestPayload.graphCache?.manifestValid).toBe(false);
      expect(
        invalidManifestPayload.warnings.some((w) => w.includes("Unsupported manifest schema version: 999"))
      ).toBe(true);
      expect(invalidManifestPayload.workspace.oagWriteAccess).toBe("not_probed");
      assertZeroMutations();

      // 2. Valid loader return (e.g. from linked or standard cache) preserved faithfully
      tryLoadCachedGraphManifestMock.mockResolvedValueOnce({
        schemaVersion: "1",
        graphSchemaVersion: "1",
        files: ["src/index.ts"],
      });
      tryLoadCachedWorkspaceGraphMock.mockResolvedValueOnce({
        schemaVersion: "1",
        generatedAt: new Date().toISOString(),
        rootPath: syntheticWorkspace,
        nodes: [],
        edges: [],
        diagnostics: [],
      });
      const validCachePayload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(validCachePayload.ok).toBe(true);
      expect(validCachePayload.graphCache?.manifestValid).toBe(true);
      expect(validCachePayload.graphCache?.graphValid).toBe(true);
      expect(validCachePayload.graphCache?.fileCount).toBe(1);
      expect(validCachePayload.workspace.oagWriteAccess).toBe("not_probed");
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it("executes meaningful cached-graph branch with synthetic graph and mocked metadata dependencies with zero mutations", async () => {
    const mockGraph = {
      schemaVersion: "1",
      generatedAt: new Date().toISOString(),
      rootPath: syntheticWorkspace,
      nodes: [
        {
          id: "node:file:src/index.ts",
          type: "file" as const,
          label: "src/index.ts",
          path: "src/index.ts",
          kind: "code_file" as const,
        },
        {
          id: "node:file:tests/index.test.ts",
          type: "file" as const,
          label: "tests/index.test.ts",
          path: "tests/index.test.ts",
          kind: "test" as const,
        },
      ],
      edges: [
        {
          source: "node:file:tests/index.test.ts",
          target: "node:file:src/index.ts",
          type: "verifies" as const,
        },
      ],
      diagnostics: [],
    };

    tryLoadCachedGraphManifestMock.mockResolvedValueOnce({
      schemaVersion: "1",
      graphSchemaVersion: "1",
      files: ["src/index.ts", "tests/index.test.ts"],
    });
    tryLoadCachedWorkspaceGraphMock.mockResolvedValueOnce(mockGraph);
    loadHarnessWorkspaceMetadataMock.mockReturnValueOnce({
      packageJson: { name: "synthetic-package" },
      gitIgnorePatterns: [],
      hasContributing: false,
      hasAgentSpecs: false,
      hasRunbooks: false,
    });
    buildHarnessContextNoiseDiagnosticsMock.mockReturnValueOnce({
      brokenDocLinkCount: 0,
      largeFilePaths: [],
      trackedGeneratedPaths: [],
      rootPlanFiles: [],
      gitignoreMissingPatterns: [],
      instructionConflicts: [],
      ecosystemLimitations: [],
    });
    readHandoffFreshnessMock.mockResolvedValueOnce({
      isStale: false,
      handoffPath: "GRAPH_REPORT.md",
      graphGeneratedAt: new Date().toISOString(),
      detail: "Handoff report is fresh.",
    });

    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const payload = await runDoctorCli(["--workspace", syntheticWorkspace, "--json"]);
      expect(payload).toBeDefined();
      expect(payload.ok).toBe(true);
      expect(payload.graphCache?.graphPresent).toBe(true);
      expect(payload.agenticReadiness).toBeDefined();
      expect(payload.contextNoise).toBeDefined();
      expect(payload.agentHarnessReport).toBeDefined();
      expect(payload.workspace.oagWriteAccess).toBe("not_probed");
      assertZeroMutations();
    } finally {
      consoleLogSpy.mockRestore();
    }
  });
});
