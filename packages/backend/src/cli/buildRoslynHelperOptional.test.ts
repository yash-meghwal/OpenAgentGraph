import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it, vi } from "vitest";
import {
  buildRoslynHelperProject,
  createContainedDotnetEnvironment,
  probeDotNetSdkForBuild,
  runOptionalRoslynHelperBuild,
  runRoslynHelperBuildCli,
} from "./buildRoslynHelperOptional.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, "../..");

describe("buildRoslynHelperOptional", () => {
  it("reports dotnet unavailable without throwing", () => {
    const spawn = vi.fn().mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "dotnet not found",
      error: undefined,
    });
    expect(probeDotNetSdkForBuild(spawn)).toEqual({
      available: false,
      reason: "dotnet not found",
    });
  });

  it("skips the Roslyn build when dotnet is unavailable", () => {
    const warnings: string[] = [];
    const spawn = vi.fn().mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "",
      error: undefined,
    });
    const result = runOptionalRoslynHelperBuild({
      warn: (message) => warnings.push(message),
      spawn,
    });
    expect(result).toEqual({
      ok: true,
      skipped: true,
      reason: "dotnet CLI unavailable.",
    });
    expect(warnings.join(" ")).toMatch(/Skipping Roslyn helper build/i);
    expect(spawn).toHaveBeenCalledWith(
      "dotnet",
      ["--version"],
      expect.objectContaining({
        timeout: 5_000,
        env: expect.objectContaining({
          DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "0",
          DOTNET_NOLOGO: "1",
          DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        }),
      })
    );
  });

  it("builds Roslyn helper when dotnet is available", () => {
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "",
        stderr: "",
        error: undefined,
      });
    const result = runOptionalRoslynHelperBuild({ spawn });
    expect(result).toEqual({ ok: true, skipped: false, stdout: "", stderr: "", status: 0 });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1]?.[0]).toBe("dotnet");
    expect(spawn.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(["build", expect.stringMatching(/RoslynHelper\.csproj$/), "-c", "Release", "--no-restore"])
    );
  });

  it("returns build failure when dotnet exists but build fails", () => {
    const spawn = vi.fn().mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "Build FAILED.",
      error: undefined,
    });
    const result = buildRoslynHelperProject({ backendRoot }, spawn);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/Build FAILED/i);
  });
});

describe("createContainedDotnetEnvironment", () => {
  it("applies mandatory canonical pins and purges mixed-case variants without mutating base", () => {
    const dirtyBase: NodeJS.ProcessEnv = {
      PATH: "C:\\tools;C:\\dotnet",
      Path: "C:\\tools;C:\\dotnet",
      DOTNET_ROOT: "C:\\dotnet",
      USERPROFILE: "C:\\Users\\Operator",
      dotnet_add_global_tools_to_path: "1",
      DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "1",
      DotNet_NoLogo: "0",
      dotnet_cli_telemetry_optout: "0",
      UNRELATED_VARIABLE: "preserved-value",
    };
    const baseSnapshot = { ...dirtyBase };

    const contained = createContainedDotnetEnvironment(dirtyBase);

    // Assert base was never mutated
    expect(dirtyBase).toEqual(baseSnapshot);

    // Assert canonical pins applied
    expect(contained.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(contained.DOTNET_NOLOGO).toBe("1");
    expect(contained.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");

    // Assert non-canonical casing was purged
    expect(contained.dotnet_add_global_tools_to_path).toBeUndefined();
    expect(contained.DotNet_NoLogo).toBeUndefined();
    expect(contained.dotnet_cli_telemetry_optout).toBeUndefined();

    // Assert unrelated settings preserved
    expect(contained.PATH).toBe("C:\\tools;C:\\dotnet");
    expect(contained.Path).toBe("C:\\tools;C:\\dotnet");
    expect(contained.DOTNET_ROOT).toBe("C:\\dotnet");
    expect(contained.USERPROFILE).toBe("C:\\Users\\Operator");
    expect(contained.UNRELATED_VARIABLE).toBe("preserved-value");

    // Successive calls produce fresh objects
    const contained2 = createContainedDotnetEnvironment(dirtyBase);
    expect(contained).not.toBe(contained2);
  });

  it("does not mutate process.env when default base is used", () => {
    const originalEnv = { ...process.env };
    const contained = createContainedDotnetEnvironment();
    expect(contained.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(process.env).toEqual(originalEnv);
  });
});

describe("restore and build separation in buildRoslynHelperProject", () => {
  it("defaults to --no-restore and never executes restore without explicit flag", () => {
    const spawn = vi.fn().mockReturnValue({
      status: 0,
      stdout: "Build succeeded.",
      stderr: "",
      error: undefined,
    });

    const result = buildRoslynHelperProject({ backendRoot }, spawn);
    expect(result.ok).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[0]).toBe("dotnet");
    expect(spawn.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["build", expect.stringMatching(/RoslynHelper\.csproj$/), "-c", "Release", "--no-restore"])
    );
    expect(spawn.mock.calls[0]?.[1]).not.toContain("restore");
    expect(spawn.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        cwd: backendRoot,
        env: expect.objectContaining({
          DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "0",
          DOTNET_NOLOGO: "1",
          DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        }),
      })
    );
  });

  it("executes restore before build when restore: true is specified", () => {
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "Restore succeeded.",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "Build succeeded.",
        stderr: "",
        error: undefined,
      });

    const result = buildRoslynHelperProject({ backendRoot, restore: true }, spawn);
    expect(result.ok).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);

    // Call 1: dotnet restore
    expect(spawn.mock.calls[0]?.[0]).toBe("dotnet");
    expect(spawn.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["restore", expect.stringMatching(/RoslynHelper\.csproj$/), "--nologo", "-v", "q"])
    );
    expect(spawn.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        cwd: backendRoot,
        env: expect.objectContaining({
          DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "0",
          DOTNET_NOLOGO: "1",
          DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        }),
      })
    );

    // Call 2: dotnet build with --no-restore
    expect(spawn.mock.calls[1]?.[0]).toBe("dotnet");
    expect(spawn.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(["build", expect.stringMatching(/RoslynHelper\.csproj$/), "-c", "Release", "--no-restore"])
    );
    expect(spawn.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({
        cwd: backendRoot,
        env: expect.objectContaining({
          DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "0",
          DOTNET_NOLOGO: "1",
          DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        }),
      })
    );
  });

  it("stops and returns failure immediately if restore fails with non-zero exit code", () => {
    const spawn = vi.fn().mockReturnValueOnce({
      status: 1,
      stdout: "",
      stderr: "Restore failed: network error.",
      error: undefined,
    });

    const result = buildRoslynHelperProject({ backendRoot, restore: true }, spawn);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(1);
    expect(result.reason).toMatch(/Restore failed: network error/i);
    expect(spawn).toHaveBeenCalledTimes(1); // Build never spawned
  });

  it("stops and returns failure immediately if restore fails with process error", () => {
    const spawn = vi.fn().mockReturnValueOnce({
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("spawn EACCES"),
    });

    const result = buildRoslynHelperProject({ backendRoot, restore: true }, spawn);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("spawn EACCES");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("stops and returns failure immediately if restore is terminated by signal", () => {
    const spawn = vi.fn().mockReturnValueOnce({
      status: null,
      signal: "SIGKILL",
      stdout: "",
      stderr: "",
      error: undefined,
    });

    const result = buildRoslynHelperProject({ backendRoot, restore: true }, spawn);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/SIGKILL/);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("returns failure when build fails with signal", () => {
    const spawn = vi.fn().mockReturnValueOnce({
      status: null,
      signal: "SIGTERM",
      stdout: "",
      stderr: "",
      error: undefined,
    });

    const result = buildRoslynHelperProject({ backendRoot }, spawn);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/SIGTERM/);
  });
});

describe("runOptionalRoslynHelperBuild truthful outcomes", () => {
  it("never converts a failed build into skipped or success", () => {
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 1,
        stdout: "",
        stderr: "MSB1009: Project file does not exist.",
        error: undefined,
      });

    const result = runOptionalRoslynHelperBuild({ backendRoot, spawn });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toMatch(/MSB1009/);
  });

  it("never converts a failed restore into skipped or success", () => {
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 1,
        stdout: "",
        stderr: "Restore error.",
        error: undefined,
      });

    const result = runOptionalRoslynHelperBuild({ backendRoot, spawn, restore: true });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toMatch(/Restore error/);
  });
});

describe("runRoslynHelperBuildCli flag validation and exit orchestration", () => {
  it("rejects unknown arguments with exit code 2 before probing SDK", () => {
    const errors: string[] = [];
    const spawn = vi.fn();

    const exitCode = runRoslynHelperBuildCli(["--unknown-flag"], {
      error: (msg) => errors.push(msg),
      spawn,
    });

    expect(exitCode).toBe(2);
    expect(errors.join(" ")).toMatch(/Unknown argument: "--unknown-flag"/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects positional arguments with exit code 2 before probing SDK", () => {
    const errors: string[] = [];
    const spawn = vi.fn();

    const exitCode = runRoslynHelperBuildCli(["some/path.csproj"], {
      error: (msg) => errors.push(msg),
      spawn,
    });

    expect(exitCode).toBe(2);
    expect(errors.join(" ")).toMatch(/Unknown argument: "some\/path\.csproj"/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects duplicate --strict flag with exit code 2 before probing SDK", () => {
    const errors: string[] = [];
    const spawn = vi.fn();

    const exitCode = runRoslynHelperBuildCli(["--strict", "--strict"], {
      error: (msg) => errors.push(msg),
      spawn,
    });

    expect(exitCode).toBe(2);
    expect(errors.join(" ")).toMatch(/Duplicate flag: "--strict"/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects duplicate --restore flag with exit code 2 before probing SDK", () => {
    const errors: string[] = [];
    const spawn = vi.fn();

    const exitCode = runRoslynHelperBuildCli(["--restore", "--restore"], {
      error: (msg) => errors.push(msg),
      spawn,
    });

    expect(exitCode).toBe(2);
    expect(errors.join(" ")).toMatch(/Duplicate flag: "--restore"/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("optional mode: exits 0 with warning when SDK is unavailable", () => {
    const warnings: string[] = [];
    const spawn = vi.fn().mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "dotnet not found",
      error: undefined,
    });

    const exitCode = runRoslynHelperBuildCli([], {
      warn: (msg) => warnings.push(msg),
      spawn,
    });

    expect(exitCode).toBe(0);
    expect(warnings.join(" ")).toMatch(/Skipping Roslyn helper build/i);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("strict mode: exits 1 with diagnostic error when SDK is unavailable", () => {
    const errors: string[] = [];
    const spawn = vi.fn().mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "dotnet not found",
      error: undefined,
    });

    const exitCode = runRoslynHelperBuildCli(["--strict"], {
      error: (msg) => errors.push(msg),
      spawn,
    });

    expect(exitCode).toBe(1);
    expect(errors.join(" ")).toMatch(/Roslyn helper build failed: .NET SDK unavailable/i);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("strict mode: exits 0 when SDK is available and build succeeds", () => {
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "Build succeeded.",
        stderr: "",
        error: undefined,
      });

    const exitCode = runRoslynHelperBuildCli(["--strict"], {
      backendRoot,
      spawn,
    });

    expect(exitCode).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[1]?.[1]).toContain("--no-restore");
  });

  it("strict mode: exits 1 when build fails", () => {
    const errors: string[] = [];
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 1,
        stdout: "",
        stderr: "NETSDK1004: Assets file not found.",
        error: undefined,
      });

    const exitCode = runRoslynHelperBuildCli(["--strict"], {
      backendRoot,
      error: (msg) => errors.push(msg),
      spawn,
    });

    expect(exitCode).toBe(1);
    expect(errors.join(" ")).toMatch(/NETSDK1004/);
  });

  it("supports combined --strict --restore with ordered restore and build", () => {
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "Restore succeeded.",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "Build succeeded.",
        stderr: "",
        error: undefined,
      });

    const exitCode = runRoslynHelperBuildCli(["--strict", "--restore"], {
      backendRoot,
      spawn,
    });

    expect(exitCode).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn.mock.calls[1]?.[1]).toContain("restore");
    expect(spawn.mock.calls[2]?.[1]).toContain("build");
    expect(spawn.mock.calls[2]?.[1]).toContain("--no-restore");
  });

  it("strict mode with --restore exits 1 if restore step fails", () => {
    const errors: string[] = [];
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 1,
        stdout: "",
        stderr: "Restore connection timeout.",
        error: undefined,
      });

    const exitCode = runRoslynHelperBuildCli(["--strict", "--restore"], {
      backendRoot,
      error: (msg) => errors.push(msg),
      spawn,
    });

    expect(exitCode).toBe(1);
    expect(errors.join(" ")).toMatch(/Restore connection timeout/);
    expect(spawn).toHaveBeenCalledTimes(2); // Build never reached
  });

  it("strict + restore orchestration verifies exact argv, platform project path, timeouts, pairwise distinct envs, and canonical pins", () => {
    const dirtyBaseEnv: NodeJS.ProcessEnv = {
      PATH: "C:\\tools;C:\\dotnet",
      Path: "C:\\tools;C:\\dotnet",
      DOTNET_CLI_HOME: "C:\\Users\\Operator\\.dotnet",
      UNRELATED_SETTING: "preserved-custom-value",
      DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "1",
      dotnet_add_global_tools_to_path: "1",
      DOTNET_NOLOGO: "0",
      DotNet_NoLogo: "0",
      DOTNET_CLI_TELEMETRY_OPTOUT: "0",
      dotnet_cli_telemetry_optout: "0",
    };
    const baseEnvSnapshot = { ...dirtyBaseEnv };
    const processEnvSnapshot = { ...process.env };

    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "Restore completed.\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "Build succeeded.\n",
        stderr: "",
        error: undefined,
      });

    const exitCode = runRoslynHelperBuildCli(["--strict", "--restore"], {
      backendRoot,
      baseEnv: dirtyBaseEnv,
      spawn,
    });

    expect(exitCode).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(3);

    // Assert baseEnv and process.env were never mutated
    expect(dirtyBaseEnv).toEqual(baseEnvSnapshot);
    expect(process.env).toEqual(processEnvSnapshot);

    const expectedProjectPath = path.join(backendRoot, "scanner-tools", "roslyn-helper", "RoslynHelper.csproj");

    // Call 0: probe
    expect(spawn.mock.calls[0]?.[0]).toBe("dotnet");
    expect(spawn.mock.calls[0]?.[1]).toEqual(["--version"]);
    expect(Number.isFinite(spawn.mock.calls[0]?.[2]?.timeout)).toBe(true);
    expect(spawn.mock.calls[0]?.[2]?.timeout).toBeGreaterThan(0);

    // Call 1: restore
    expect(spawn.mock.calls[1]?.[0]).toBe("dotnet");
    expect(spawn.mock.calls[1]?.[1]).toEqual(["restore", expectedProjectPath, "--nologo", "-v", "q"]);
    expect(spawn.mock.calls[1]?.[2]?.cwd).toBe(backendRoot);
    expect(Number.isFinite(spawn.mock.calls[1]?.[2]?.timeout)).toBe(true);
    expect(spawn.mock.calls[1]?.[2]?.timeout).toBeGreaterThan(0);

    // Call 2: build
    expect(spawn.mock.calls[2]?.[0]).toBe("dotnet");
    expect(spawn.mock.calls[2]?.[1]).toEqual(["build", expectedProjectPath, "-c", "Release", "--nologo", "--no-restore", "-v", "q"]);
    expect(spawn.mock.calls[2]?.[2]?.cwd).toBe(backendRoot);
    expect(Number.isFinite(spawn.mock.calls[2]?.[2]?.timeout)).toBe(true);
    expect(spawn.mock.calls[2]?.[2]?.timeout).toBeGreaterThan(0);

    // Environment containment assertions across all three calls
    const env0 = spawn.mock.calls[0]?.[2]?.env;
    const env1 = spawn.mock.calls[1]?.[2]?.env;
    const env2 = spawn.mock.calls[2]?.[2]?.env;

    for (const env of [env0, env1, env2]) {
      expect(env).toBeDefined();
      expect(env).not.toBe(dirtyBaseEnv);

      // Canonical pins hold
      expect(env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
      expect(env.DOTNET_NOLOGO).toBe("1");
      expect(env.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");

      // Non-canonical casing purged
      expect(env.dotnet_add_global_tools_to_path).toBeUndefined();
      expect(env.DotNet_NoLogo).toBeUndefined();
      expect(env.dotnet_cli_telemetry_optout).toBeUndefined();

      // Only canonical controlled keys remain among controlled names
      for (const key of Object.keys(env)) {
        if (["DOTNET_ADD_GLOBAL_TOOLS_TO_PATH", "DOTNET_NOLOGO", "DOTNET_CLI_TELEMETRY_OPTOUT"].includes(key.toUpperCase())) {
          expect(["DOTNET_ADD_GLOBAL_TOOLS_TO_PATH", "DOTNET_NOLOGO", "DOTNET_CLI_TELEMETRY_OPTOUT"]).toContain(key);
        }
      }

      // Unrelated values unchanged
      expect(env.PATH).toBe(dirtyBaseEnv.PATH);
      expect(env.Path).toBe(dirtyBaseEnv.Path);
      expect(env.DOTNET_CLI_HOME).toBe(dirtyBaseEnv.DOTNET_CLI_HOME);
      expect(env.UNRELATED_SETTING).toBe(dirtyBaseEnv.UNRELATED_SETTING);
    }

    // Pairwise distinct environment objects
    expect(env0).not.toBe(env1);
    expect(env1).not.toBe(env2);
    expect(env0).not.toBe(env2);
  });

  it("optional mode: exits 1 with error diagnostic and no skip warning when probe succeeds but build fails", () => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 1,
        stdout: "",
        stderr: "MSB1009: Project file does not exist.",
        error: undefined,
      });

    const exitCode = runRoslynHelperBuildCli([], {
      backendRoot,
      error: (msg) => errors.push(msg),
      warn: (msg) => warnings.push(msg),
      spawn,
    });

    expect(exitCode).toBe(1);
    expect(errors.join(" ")).toMatch(/MSB1009/);
    expect(warnings).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("optional mode with --restore: exits 1 with error diagnostic, no skip warning, and no build attempt when restore fails", () => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const spawn = vi.fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: "8.0.100\n",
        stderr: "",
        error: undefined,
      })
      .mockReturnValueOnce({
        status: 1,
        stdout: "",
        stderr: "Restore connection timeout.",
        error: undefined,
      });

    const exitCode = runRoslynHelperBuildCli(["--restore"], {
      backendRoot,
      error: (msg) => errors.push(msg),
      warn: (msg) => warnings.push(msg),
      spawn,
    });

    expect(exitCode).toBe(1);
    expect(errors.join(" ")).toMatch(/Restore connection timeout/);
    expect(warnings).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(2); // Probe and restore only; build never called
    expect(spawn.mock.calls[0]?.[1]).toEqual(["--version"]);
    expect(spawn.mock.calls[1]?.[1]).toEqual(
      expect.arrayContaining(["restore"])
    );
  });
});

describe("package.json build:roslyn-helper script configuration", () => {
  it("routes strict build through the wrapper source via tsx src/cli/buildRoslynHelperOptional.ts --strict", () => {
    const pkgPath = path.join(backendRoot, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    expect(pkg.scripts["build:roslyn-helper"]).toBe("tsx src/cli/buildRoslynHelperOptional.ts --strict");
    expect(pkg.scripts["build:roslyn-helper:optional"]).toBe("tsx src/cli/buildRoslynHelperOptional.ts");
  });
});
