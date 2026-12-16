import { EventEmitter } from "events";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, lstatMock, accessMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  lstatMock: vi.fn(),
  accessMock: vi.fn(),
}));

vi.mock("child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("fs/promises", () => ({
  default: {
    lstat: lstatMock,
    access: accessMock,
  },
}));

import {
  OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV,
  isFullyQualifiedRoslynHelperPath,
  readRoslynHelperOverrideFromEnv,
  resolveRoslynHelperDllCandidates,
  validateRoslynHelperLeaf,
  resolveAndValidateRoslynHelper,
  findRoslynHelperDllPath,
  ensureRoslynHelperPrepared,
  buildRoslynHelper,
} from "./roslynHelperPreparation.js";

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

describe("Roslyn helper origin, leaf validation, and offline contract", () => {
  let incomingEnvSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    spawnMock.mockReset();
    lstatMock.mockReset();
    accessMock.mockReset();
    incomingEnvSnapshot = { ...process.env };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    expect(process.env).toEqual(incomingEnvSnapshot);
    vi.clearAllMocks();
  });

  it("anchors candidate strictly to module directory and excludes CWD or workspace candidates", () => {
    const candidates = resolveRoslynHelperDllCandidates();
    expect(candidates).toHaveLength(1);
    const candidate = candidates[0]!;
    expect(candidate.replace(/\\/g, "/")).toContain("scanner-tools/roslyn-helper/bin/Release/net8.0/RoslynHelper.dll");
    expect(candidate).not.toContain("Debug");

    const expectedReserved = path.resolve(__dirname, "../../../scanner-tools/roslyn-helper/bin/Release/net8.0/RoslynHelper.dll");
    expect(candidate).toBe(expectedReserved);
  });

  it("handles reserved helper present versus absent with honest fallback and zero build calls", async () => {
    // Absent reserved helper
    lstatMock.mockRejectedValue(new Error("ENOENT: no such file or directory"));
    const absentResult = await ensureRoslynHelperPrepared();
    expect(absentResult.availability.status).toBe("unavailable");
    expect(absentResult.availability.fallbackReason).toContain("Roslyn helper binary not found");
    expect(absentResult.dllPath).toBeUndefined();
    expect(spawnMock).not.toHaveBeenCalled();

    // Present reserved helper
    lstatMock.mockResolvedValue({ isSymbolicLink: () => false, isFile: () => true });
    mockDotnetVersionOnce(0);
    const presentResult = await ensureRoslynHelperPrepared();
    expect(presentResult.availability.status).toBe("enabled");
    expect(presentResult.dllPath).toBeDefined();
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  describe("fully qualified path grammar validation", () => {
    it("accepts Windows fully qualified paths and rejects rooted/drive-relative/device paths", () => {
      // Valid Windows drive-absolute
      expect(isFullyQualifiedRoslynHelperPath("C:\\tools\\RoslynHelper.dll", "win32")).toBe(true);
      expect(isFullyQualifiedRoslynHelperPath("d:/tools/RoslynHelper.dll", "win32")).toBe(true);
      expect(isFullyQualifiedRoslynHelperPath("Z:\\RoslynHelper.dll", "win32")).toBe(true);

      // Valid Windows complete UNC
      expect(isFullyQualifiedRoslynHelperPath("\\\\server\\share\\RoslynHelper.dll", "win32")).toBe(true);
      expect(isFullyQualifiedRoslynHelperPath("//server/share/RoslynHelper.dll", "win32")).toBe(true);

      // Valid Windows extended-length paths
      expect(isFullyQualifiedRoslynHelperPath("\\\\?\\C:\\tools\\RoslynHelper.dll", "win32")).toBe(true);
      expect(isFullyQualifiedRoslynHelperPath("\\\\?\\UNC\\server\\share\\RoslynHelper.dll", "win32")).toBe(true);

      // Rejected: single-rooted (drive-relative to current drive)
      expect(isFullyQualifiedRoslynHelperPath("\\RoslynHelper.dll", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("/RoslynHelper.dll", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("\\dir\\RoslynHelper.dll", "win32")).toBe(false);

      // Rejected: drive-relative (relative to cwd on that drive)
      expect(isFullyQualifiedRoslynHelperPath("C:RoslynHelper.dll", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("C:dir\\RoslynHelper.dll", "win32")).toBe(false);

      // Rejected: device namespaces
      expect(isFullyQualifiedRoslynHelperPath("\\\\.\\C:\\RoslynHelper.dll", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("\\\\.\\pipe\\RoslynHelper.dll", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("\\\\?\\Volume{123}\\RoslynHelper.dll", "win32")).toBe(false);

      // Rejected: incomplete UNC
      expect(isFullyQualifiedRoslynHelperPath("\\\\server", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("\\\\server\\share", "win32")).toBe(false);

      // Rejected: empty, whitespace-only, embedded NUL
      expect(isFullyQualifiedRoslynHelperPath("", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("   ", "win32")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("C:\\tools\0\\RoslynHelper.dll", "win32")).toBe(false);
    });

    it("accepts POSIX absolute paths and retains exact characters including whitespace", () => {
      expect(isFullyQualifiedRoslynHelperPath("/opt/tools/RoslynHelper.dll", "linux")).toBe(true);
      expect(isFullyQualifiedRoslynHelperPath("/opt/my tools/RoslynHelper.dll", "linux")).toBe(true);
      expect(isFullyQualifiedRoslynHelperPath("/opt/tools/ RoslynHelper.dll", "linux")).toBe(true);

      // Rejected POSIX
      expect(isFullyQualifiedRoslynHelperPath("relative/RoslynHelper.dll", "linux")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("./RoslynHelper.dll", "linux")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("", "linux")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("   ", "linux")).toBe(false);
      expect(isFullyQualifiedRoslynHelperPath("/opt/tools\0/RoslynHelper.dll", "linux")).toBe(false);
    });
  });

  describe("exact input preservation without silent trimming", () => {
    it("asserts exact whitespace-containing path reaches lstat without trimming", async () => {
      const whitespacePath = path.resolve("C:/my tools/spaced dir/RoslynHelper.dll");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, whitespacePath);

      lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
      mockDotnetVersionOnce(0);

      const result = await ensureRoslynHelperPrepared();
      expect(result.availability.status).toBe("enabled");
      expect(result.dllPath).toBe(whitespacePath);

      expect(lstatMock).toHaveBeenCalledTimes(1);
      expect(lstatMock).toHaveBeenCalledWith(whitespacePath);
    });

    it("does not silently trim leading/trailing whitespace to repair invalid path", async () => {
      const untrimmedPath = "  C:\\tools\\RoslynHelper.dll  ";
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, untrimmedPath);

      const resolution = await resolveAndValidateRoslynHelper();
      expect(resolution.isOverride).toBe(true);
      expect(resolution.dllPath).toBeUndefined();
      expect(resolution.unavailableReason).toMatch(/fully qualified path/i);
      expect(lstatMock).not.toHaveBeenCalled();
    });
  });

  // Only model the platform for mocked discovery. Never mutate Node's process.platform.
  function modelPlatform(platform: NodeJS.Platform) {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  }

  it("on Linux only the exact override key participates in discovery and validation", async () => {
    modelPlatform("linux");
    const env = {
      OPENAGENTGRAPH_ROSLYN_HELPER_PATH: "/approved/RoslynHelper.dll",
      openagentgraph_roslyn_helper_path: "/unrelated/RoslynHelper.dll",
    };
    expect(resolveRoslynHelperDllCandidates(env)).toEqual([env.OPENAGENTGRAPH_ROSLYN_HELPER_PATH]);
    lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
    expect(await findRoslynHelperDllPath(env)).toBe(env.OPENAGENTGRAPH_ROSLYN_HELPER_PATH);
    expect(lstatMock).toHaveBeenCalledExactlyOnceWith(env.OPENAGENTGRAPH_ROSLYN_HELPER_PATH);
  });

  describe("Windows case-variant environment agreement and conflict rejection", () => {
    it("reads case-variant environment keys identically on Windows", () => {
      const lower = readRoslynHelperOverrideFromEnv(
        { openagentgraph_roslyn_helper_path: "C:\\custom\\RoslynHelper.dll" },
        "win32"
      );
      expect(lower.conflict).toBeFalsy();
      expect(lower.value).toBe("C:\\custom\\RoslynHelper.dll");

      const mixed = readRoslynHelperOverrideFromEnv(
        { OpenAgentGraph_Roslyn_Helper_Path: "C:\\custom\\RoslynHelper.dll" },
        "win32"
      );
      expect(mixed.conflict).toBeFalsy();
      expect(mixed.value).toBe("C:\\custom\\RoslynHelper.dll");
    });

    it("rejects conflicting case-variant environment entries with conflict: true", () => {
      const conflicted = readRoslynHelperOverrideFromEnv(
        {
          OPENAGENTGRAPH_ROSLYN_HELPER_PATH: "C:\\pathA\\RoslynHelper.dll",
          openagentgraph_roslyn_helper_path: "C:\\pathB\\RoslynHelper.dll",
        },
        "win32"
      );
      expect(conflicted.conflict).toBe(true);
      expect(conflicted.value).toBeUndefined();
    });

    it("resolveAndValidateRoslynHelper reports unavailable on case conflict without lstat", async () => {
      modelPlatform("win32");
      const resolution = await resolveAndValidateRoslynHelper({
        OPENAGENTGRAPH_ROSLYN_HELPER_PATH: "C:\\pathA\\RoslynHelper.dll",
        openagentgraph_roslyn_helper_path: "C:\\pathB\\RoslynHelper.dll",
      });
      expect(resolution.isOverride).toBe(true);
      expect(resolution.unavailableReason).toMatch(/conflicting case-variant/i);
      expect(lstatMock).not.toHaveBeenCalled();
    });

    it("discovery candidates and preparation agree for case-variant settings", async () => {
      modelPlatform("win32");
      const env = { openagentgraph_roslyn_helper_path: "C:\\agreed\\RoslynHelper.dll" };
      const candidates = resolveRoslynHelperDllCandidates(env);
      expect(candidates).toEqual(["C:\\agreed\\RoslynHelper.dll"]);

      lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
      const resolution = await resolveAndValidateRoslynHelper(env);
      expect(resolution.dllPath).toBe("C:\\agreed\\RoslynHelper.dll");
    });
  });

  describe("resolver input unambiguous dispatch and unrelated environment keys", () => {
    it("selects designated path when unrelated value and conflict keys are present in env", async () => {
      const designated = path.resolve("C:/approved/RoslynHelper.dll");
      const unrelated = path.resolve("C:/unrelated/RoslynHelper.dll");
      const envWithUnrelated: NodeJS.ProcessEnv = {
        [OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV]: designated,
        value: unrelated,
        conflict: "1",
        constructor: "unrelated",
      };

      // Candidate descriptions select designated path only
      const candidates = resolveRoslynHelperDllCandidates(envWithUnrelated);
      expect(candidates).toEqual([designated]);

      // Validated discovery selects designated path only
      lstatMock.mockImplementation(async (target: string) => {
        if (target === designated) {
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw new Error(`Unexpected lstat on unrelated target: ${target}`);
      });

      const resolution = await resolveAndValidateRoslynHelper(envWithUnrelated);
      expect(resolution.isOverride).toBe(true);
      expect(resolution.dllPath).toBe(designated);
      expect(lstatMock).toHaveBeenCalledWith(designated);
      expect(lstatMock).not.toHaveBeenCalledWith(unrelated);

      // findRoslynHelperDllPath delegates to the environment-only entrypoint
      const found = await findRoslynHelperDllPath(envWithUnrelated);
      expect(found).toBe(designated);
    });

    it("checks only reserved automatic candidate when override is absent despite unrelated value/conflict keys", async () => {
      const unrelated = path.resolve("C:/unrelated/RoslynHelper.dll");
      const envWithUnrelated: NodeJS.ProcessEnv = {
        value: unrelated,
        conflict: "1",
        constructor: "unrelated",
      };

      const expectedReserved = path.resolve(
        __dirname,
        "../../../scanner-tools/roslyn-helper/bin/Release/net8.0/RoslynHelper.dll"
      );

      // Candidate descriptions contain only reserved path
      const candidates = resolveRoslynHelperDllCandidates(envWithUnrelated);
      expect(candidates).toEqual([expectedReserved]);

      // Validated discovery checks only the reserved path
      lstatMock.mockImplementation(async (target: string) => {
        if (target === expectedReserved) {
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw new Error(`Unexpected lstat on unrelated target: ${target}`);
      });

      const resolution = await resolveAndValidateRoslynHelper(envWithUnrelated);
      expect(resolution.isOverride).toBe(false);
      expect(resolution.dllPath).toBe(expectedReserved);
      expect(lstatMock).toHaveBeenCalledWith(expectedReserved);
      expect(lstatMock).not.toHaveBeenCalledWith(unrelated);

      const found = await findRoslynHelperDllPath(envWithUnrelated);
      expect(found).toBe(expectedReserved);
    });

    it("reports unavailable with zero fallback and zero spawn/build for invalid override despite valid unrelated value", async () => {
      const unrelatedValidLooking = path.resolve("C:/valid/RoslynHelper.dll");
      // Setup fake filesystem where unrelated path and reserved path would succeed
      lstatMock.mockImplementation(async (target: string) => {
        if (target === unrelatedValidLooking || String(target).includes("scanner-tools")) {
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw new Error("missing");
      });

      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, "C:relative.dll");
      vi.stubEnv("value", unrelatedValidLooking);
      vi.stubEnv("conflict", "false");

      const resolution = await resolveAndValidateRoslynHelper();
      expect(resolution.isOverride).toBe(true);
      expect(resolution.dllPath).toBeUndefined();
      expect(resolution.unavailableReason).toMatch(/fully qualified path/i);

      // Zero lstat, zero spawn, zero build
      expect(lstatMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();

      const prepared = await ensureRoslynHelperPrepared({ autoBuild: true });
      expect(prepared.availability.status).toBe("unavailable");
      expect(prepared.availability.fallbackReason).toMatch(/fully qualified path/i);
      expect(prepared.dllPath).toBeUndefined();
      expect(lstatMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("returns empty candidate descriptions array on real case conflict, and unrelated keys do not create conflicts", async () => {
      modelPlatform("win32");
      const conflictingEnv: NodeJS.ProcessEnv = {
        OPENAGENTGRAPH_ROSLYN_HELPER_PATH: "C:\\pathA\\RoslynHelper.dll",
        openagentgraph_roslyn_helper_path: "C:\\pathB\\RoslynHelper.dll",
        value: "C:\\unrelated\\RoslynHelper.dll",
        conflict: "true",
      };

      // Synchronous candidate descriptions return empty array [], not [""]
      const candidates = resolveRoslynHelperDllCandidates(conflictingEnv);
      expect(candidates).toEqual([]);

      const resolution = await resolveAndValidateRoslynHelper(conflictingEnv);
      expect(resolution.isOverride).toBe(true);
      expect(resolution.dllPath).toBeUndefined();
      expect(resolution.unavailableReason).toMatch(/conflicting case-variant/i);
      expect(lstatMock).not.toHaveBeenCalled();

      const found = await findRoslynHelperDllPath(conflictingEnv);
      expect(found).toBeUndefined();

      // Unrelated keys alone do not create a conflict
      const nonConflictingEnv: NodeJS.ProcessEnv = {
        OPENAGENTGRAPH_ROSLYN_HELPER_PATH: "C:\\pathA\\RoslynHelper.dll",
        value: "C:\\pathB\\RoslynHelper.dll",
        conflict: "yes",
      };
      const candidatesNonConflicting = resolveRoslynHelperDllCandidates(nonConflictingEnv);
      expect(candidatesNonConflicting).toEqual(["C:\\pathA\\RoslynHelper.dll"]);
    });
  });

  describe("zero file checks and zero fallback on invalid grammar", () => {
    it("causes zero lstat calls, zero spawn calls, and no fallback when override is drive-relative", async () => {
      // Even if the reserved candidate exists in the fake filesystem
      lstatMock.mockImplementation(async (target) => {
        if (String(target).includes("scanner-tools")) {
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw new Error("missing");
      });

      // Drive-relative override
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, "C:RoslynHelper.dll");

      const result = await ensureRoslynHelperPrepared({ autoBuild: true });
      expect(result.availability.status).toBe("unavailable");
      expect(result.availability.fallbackReason).toMatch(/fully qualified path/i);
      expect(result.dllPath).toBeUndefined();

      // Zero lstat, zero spawn, zero build
      expect(lstatMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("causes zero lstat calls and zero fallback when override is single-rooted", async () => {
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, "\\RoslynHelper.dll");

      const result = await ensureRoslynHelperPrepared({ autoBuild: true });
      expect(result.availability.status).toBe("unavailable");
      expect(result.availability.fallbackReason).toMatch(/fully qualified path/i);
      expect(result.dllPath).toBeUndefined();

      expect(lstatMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("causes zero lstat calls and zero fallback when override is whitespace-only", async () => {
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, "   ");

      const result = await ensureRoslynHelperPrepared({ autoBuild: true });
      expect(result.availability.status).toBe("unavailable");
      expect(result.availability.fallbackReason).toMatch(/fully qualified path/i);
      expect(result.dllPath).toBeUndefined();

      expect(lstatMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  describe("OPENAGENTGRAPH_ROSLYN_HELPER_PATH override validation", () => {
    it("accepts a valid absolute regular file and uses it as candidate", async () => {
      const validPath = path.resolve("C:/valid/RoslynHelper.dll");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, validPath);

      expect(resolveRoslynHelperDllCandidates()).toEqual([validPath]);

      lstatMock.mockResolvedValue({ isSymbolicLink: () => false, isFile: () => true });
      mockDotnetVersionOnce(0);

      const result = await ensureRoslynHelperPrepared();
      expect(result.availability.status).toBe("enabled");
      expect(result.dllPath).toBe(validPath);
    });

    it("rejects non-existent override file without fallback or build", async () => {
      const missingPath = path.resolve("C:/missing/RoslynHelper.dll");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, missingPath);

      lstatMock.mockRejectedValue(new Error("ENOENT: no such file or directory"));

      const result = await ensureRoslynHelperPrepared({ autoBuild: true });
      expect(result.availability.status).toBe("unavailable");
      expect(result.availability.fallbackReason).toMatch(/not accessible/i);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("rejects directory override path without fallback or build", async () => {
      const dirPath = path.resolve("C:/path/is/a/directory");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, dirPath);

      lstatMock.mockResolvedValue({ isSymbolicLink: () => false, isFile: () => false });

      const result = await ensureRoslynHelperPrepared({ autoBuild: true });
      expect(result.availability.status).toBe("unavailable");
      expect(result.availability.fallbackReason).toMatch(/regular file/i);
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it("rejects leaf symlink override path without fallback or build", async () => {
      const symlinkPath = path.resolve("C:/link/RoslynHelper.dll");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, symlinkPath);

      lstatMock.mockResolvedValue({ isSymbolicLink: () => true, isFile: () => true });

      const result = await ensureRoslynHelperPrepared({ autoBuild: true });
      expect(result.availability.status).toBe("unavailable");
      expect(result.availability.fallbackReason).toMatch(/cannot be a symbolic link/i);
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  describe("leaf revalidation and no-cache lifecycle", () => {
    it("handles same-path disappearance without serving stale enabled cache", async () => {
      const validPath = path.resolve("C:/transient/RoslynHelper.dll");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, validPath);

      // 1st call: file exists
      lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
      mockDotnetVersionOnce(0);
      const first = await ensureRoslynHelperPrepared();
      expect(first.availability.status).toBe("enabled");
      expect(first.dllPath).toBe(validPath);

      // 2nd call: file deleted
      lstatMock.mockRejectedValueOnce(new Error("ENOENT"));
      const second = await ensureRoslynHelperPrepared();
      expect(second.availability.status).toBe("unavailable");
      expect(second.dllPath).toBeUndefined();
    });

    it("handles file-to-directory replacement dynamically", async () => {
      const targetPath = path.resolve("C:/mutable/RoslynHelper.dll");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, targetPath);

      // 1st call: regular file
      lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
      mockDotnetVersionOnce(0);
      const first = await ensureRoslynHelperPrepared();
      expect(first.availability.status).toBe("enabled");

      // 2nd call: replaced by directory
      lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => false });
      const second = await ensureRoslynHelperPrepared();
      expect(second.availability.status).toBe("unavailable");
      expect(second.availability.fallbackReason).toMatch(/regular file/i);
    });

    it("handles override A-to-B change and override removal across preparation calls", async () => {
      const pathA = path.resolve("C:/overrideA/RoslynHelper.dll");
      const pathB = path.resolve("C:/overrideB/RoslynHelper.dll");

      // Call with Path A
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, pathA);
      lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
      mockDotnetVersionOnce(0);
      const resA = await ensureRoslynHelperPrepared();
      expect(resA.dllPath).toBe(pathA);

      // Call with Path B
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, pathB);
      lstatMock.mockResolvedValueOnce({ isSymbolicLink: () => false, isFile: () => true });
      mockDotnetVersionOnce(0);
      const resB = await ensureRoslynHelperPrepared();
      expect(resB.dllPath).toBe(pathB);

      // Call after removal of override (unstubAllEnvs restores back to clean incoming env)
      vi.unstubAllEnvs();
      lstatMock.mockRejectedValueOnce(new Error("ENOENT"));
      const resRemoved = await ensureRoslynHelperPrepared();
      expect(resRemoved.availability.status).toBe("unavailable");
      expect(resRemoved.dllPath).toBeUndefined();
    });
  });

  describe("captured environment consistency", () => {
    it("uses captured override choice through async operations even if env changes concurrently", async () => {
      const initialPath = path.resolve("C:/initial/RoslynHelper.dll");
      vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, initialPath);

      lstatMock.mockImplementation(async (target) => {
        if (target === initialPath) {
          // Concurrently mutate environment while lstat is resolving
          vi.stubEnv(OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV, path.resolve("C:/mutated/RoslynHelper.dll"));
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw new Error("missing");
      });
      mockDotnetVersionOnce(0);

      const result = await ensureRoslynHelperPrepared();
      expect(result.availability.status).toBe("enabled");
      // Must use captured initialPath, not the mutated env value
      expect(result.dllPath).toBe(initialPath);

      // Next preparation fresh call will see the new choice
      lstatMock.mockRejectedValueOnce(new Error("missing"));
      const nextResult = await ensureRoslynHelperPrepared();
      expect(nextResult.availability.status).toBe("unavailable");

      // Deliberate A-to-B mutation in concurrency test restored before teardown
      vi.unstubAllEnvs();
    });
  });

  describe("explicit buildRoslynHelper API preservation", () => {
    it("remains callable and reports project not found when projectPath is absent", async () => {
      accessMock.mockRejectedValue(new Error("ENOENT"));

      const buildResult = await buildRoslynHelper();
      expect(buildResult.succeeded).toBe(false);
      expect(buildResult.reason).toContain("Roslyn helper project file not found");
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });
});
