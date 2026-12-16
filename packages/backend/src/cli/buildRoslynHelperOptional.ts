import { spawnSync, type SpawnSyncReturns } from "child_process";
import path from "path";

export const DOTNET_PROBE_TIMEOUT_MS = 5_000;
export const ROSLYN_HELPER_BUILD_TIMEOUT_MS = 120_000;
export const ROSLYN_HELPER_PROJECT_RELATIVE = "scanner-tools/roslyn-helper/RoslynHelper.csproj";

const CONTROLLED_KEYS_UPPERCASE = new Set([
  "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH",
  "DOTNET_NOLOGO",
  "DOTNET_CLI_TELEMETRY_OPTOUT",
]);

/**
 * Creates a fresh child process environment object with mandatory .NET CLI
 * containment pins applied last, ensuring no duplicate or mixed-case variants
 * conflict on Windows or trigger persistent global tool PATH registration.
 *
 * Preserves all unrelated environment variables (including PATH/Path,
 * DOTNET_CLI_HOME, USERPROFILE/HOME, DOTNET_ROOT, and architecture pins)
 * without mutation of the base input or process.env.
 */
export function createContainedDotnetEnvironment(
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(base)) {
    if (key && !CONTROLLED_KEYS_UPPERCASE.has(key.toUpperCase())) {
      env[key] = value;
    }
  }

  // Mandatory canonical child environment pins applied LAST.
  env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = "0";
  env.DOTNET_NOLOGO = "1";
  env.DOTNET_CLI_TELEMETRY_OPTOUT = "1";

  return env;
}

export interface DotNetProbeResult {
  available: boolean;
  reason?: string;
  version?: string;
}

export interface RoslynHelperBuildResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  stdout?: string;
  stderr?: string;
  status?: number | null;
}

function resolveBackendPackageRoot() {
  return path.resolve(__dirname, "../..");
}

export function probeDotNetSdkForBuild(
  spawn: typeof spawnSync = spawnSync,
  baseEnv?: NodeJS.ProcessEnv
): DotNetProbeResult {
  let result: SpawnSyncReturns<string>;
  try {
    result = spawn("dotnet", ["--version"], {
      encoding: "utf8",
      timeout: DOTNET_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
      env: createContainedDotnetEnvironment(baseEnv),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      reason: message.includes("ENOENT") ? "dotnet CLI unavailable." : message,
    };
  }

  if (result.error) {
    const message = result.error.message;
    return {
      available: false,
      reason: message.includes("ENOENT") ? "dotnet CLI unavailable." : message,
    };
  }
  if (result.status !== 0 || result.signal) {
    return {
      available: false,
      reason: (result.stderr || "").trim() || "dotnet CLI unavailable.",
    };
  }

  return {
    available: true,
    version: (result.stdout || "").trim() || undefined,
  };
}

export function buildRoslynHelperProject(
  input: {
    backendRoot?: string;
    timeoutMs?: number;
    restoreTimeoutMs?: number;
    restore?: boolean;
    baseEnv?: NodeJS.ProcessEnv;
  } = {},
  spawn: typeof spawnSync = spawnSync
): RoslynHelperBuildResult {
  const backendRoot = input.backendRoot ?? resolveBackendPackageRoot();
  const projectPath = path.join(backendRoot, ROSLYN_HELPER_PROJECT_RELATIVE);

  if (input.restore) {
    let restoreResult: SpawnSyncReturns<string>;
    try {
      restoreResult = spawn(
        "dotnet",
        ["restore", projectPath, "--nologo", "-v", "q"],
        {
          cwd: backendRoot,
          encoding: "utf8",
          timeout: input.restoreTimeoutMs ?? input.timeoutMs ?? ROSLYN_HELPER_BUILD_TIMEOUT_MS,
          stdio: ["ignore", "pipe", "pipe"],
          env: createContainedDotnetEnvironment(input.baseEnv),
        }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: message };
    }

    if (restoreResult.error) {
      return {
        ok: false,
        reason: restoreResult.error.message,
        stderr: restoreResult.stderr,
        stdout: restoreResult.stdout,
      };
    }
    if (restoreResult.status !== 0 || restoreResult.signal) {
      const detail = (restoreResult.stderr || restoreResult.stdout || "").trim();
      return {
        ok: false,
        reason:
          detail
          || (restoreResult.signal
            ? `Roslyn helper restore terminated by signal ${restoreResult.signal}.`
            : "Roslyn helper restore failed."),
        stderr: restoreResult.stderr,
        stdout: restoreResult.stdout,
        status: restoreResult.status,
      };
    }
  }

  let result: SpawnSyncReturns<string>;
  try {
    result = spawn(
      "dotnet",
      ["build", projectPath, "-c", "Release", "--nologo", "--no-restore", "-v", "q"],
      {
        cwd: backendRoot,
        encoding: "utf8",
        timeout: input.timeoutMs ?? ROSLYN_HELPER_BUILD_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
        env: createContainedDotnetEnvironment(input.baseEnv),
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: message };
  }

  if (result.error) {
    return { ok: false, reason: result.error.message, stderr: result.stderr, stdout: result.stdout };
  }
  if (result.status !== 0 || result.signal) {
    const detail = (result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason:
        detail
        || (result.signal
          ? `Roslyn helper build terminated by signal ${result.signal}.`
          : "Roslyn helper build failed."),
      stderr: result.stderr,
      stdout: result.stdout,
      status: result.status,
    };
  }

  return { ok: true, stdout: result.stdout, stderr: result.stderr, status: result.status };
}

/**
 * Runs the optional Roslyn helper build wrapper.
 *
 * NOTE: In optional mode, returning `{ ok: true, skipped: true }` indicates that
 * the optional wrapper completed without error by skipping compilation when the
 * .NET SDK is unavailable. It does NOT indicate successful helper compilation.
 */
export function runOptionalRoslynHelperBuild(
  input: {
    backendRoot?: string;
    warn?: (message: string) => void;
    spawn?: typeof spawnSync;
    restore?: boolean;
    baseEnv?: NodeJS.ProcessEnv;
  } = {}
): RoslynHelperBuildResult {
  const warn = input.warn ?? ((message: string) => console.warn(message));
  const spawn = input.spawn ?? spawnSync;
  const probe = probeDotNetSdkForBuild(spawn, input.baseEnv);
  if (!probe.available) {
    warn(
      `Skipping Roslyn helper build: ${probe.reason ?? "dotnet CLI unavailable."} `
        + "C# semantic edges will use structural fallback during verify:graph."
    );
    return { ok: true, skipped: true, reason: probe.reason };
  }

  const build = buildRoslynHelperProject(
    {
      backendRoot: input.backendRoot,
      restore: input.restore,
      baseEnv: input.baseEnv,
    },
    spawn
  );
  if (!build.ok) {
    return { ...build, skipped: false };
  }
  return { ok: true, skipped: false, stdout: build.stdout, stderr: build.stderr, status: build.status };
}

export function runRoslynHelperBuildCli(
  argv: string[],
  input: {
    backendRoot?: string;
    spawn?: typeof spawnSync;
    warn?: (message: string) => void;
    error?: (message: string) => void;
    baseEnv?: NodeJS.ProcessEnv;
  } = {}
): number {
  const warn = input.warn ?? ((message: string) => console.warn(message));
  const error = input.error ?? ((message: string) => console.error(message));

  let strictCount = 0;
  let restoreCount = 0;

  for (const arg of argv) {
    if (arg === "--strict") {
      strictCount++;
    } else if (arg === "--restore") {
      restoreCount++;
    } else {
      error(`Unknown argument: "${arg}". Supported flags are --strict and --restore.`);
      return 2;
    }
  }

  if (strictCount > 1) {
    error(`Duplicate flag: "--strict" specified ${strictCount} times.`);
    return 2;
  }

  if (restoreCount > 1) {
    error(`Duplicate flag: "--restore" specified ${restoreCount} times.`);
    return 2;
  }

  const isStrict = strictCount === 1;
  const isRestore = restoreCount === 1;
  const spawn = input.spawn ?? spawnSync;

  const probe = probeDotNetSdkForBuild(spawn, input.baseEnv);
  if (!probe.available) {
    if (isStrict) {
      error(
        `Roslyn helper build failed: .NET SDK unavailable (${probe.reason ?? "dotnet CLI unavailable."}).`
      );
      return 1;
    }
    warn(
      `Skipping Roslyn helper build: ${probe.reason ?? "dotnet CLI unavailable."} `
        + "C# semantic edges will use structural fallback during verify:graph."
    );
    return 0;
  }

  const build = buildRoslynHelperProject(
    {
      backendRoot: input.backendRoot,
      restore: isRestore,
      baseEnv: input.baseEnv,
    },
    spawn
  );

  if (!build.ok) {
    error(build.reason ?? "Roslyn helper build failed.");
    return 1;
  }

  return 0;
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (
  !process.env.VITEST
  && /\/(?:src|dist)\/cli\/buildRoslynHelperOptional\.(?:ts|js)$/.test(invokedPath)
) {
  const exitCode = runRoslynHelperBuildCli(process.argv.slice(2));
  process.exitCode = exitCode;
}