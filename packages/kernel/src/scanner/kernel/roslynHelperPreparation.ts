import { spawn } from "child_process";
import fs from "fs/promises";
import path from "path";
import { buildGraphAnalyzerAvailability, type GraphAnalyzerAvailability } from "@openagentgraph/shared";
import { runAnalyzerHelper } from "./analyzerHelperRunner.js";
import { createContainedDotnetEnvironment } from "./containedDotnetEnvironment.js";

export const OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV = "OPENAGENTGRAPH_ROSLYN_HELPER_PATH";

/**
 * Validates whether a candidate helper path is fully qualified (non-drive-relative,
 * non-single-rooted, non-empty, and free of embedded NUL bytes).
 *
 * Windows grammar:
 * - Ordinary drive-absolute: e.g. C:\dir\file or C:/dir/file
 * - Complete UNC: e.g. \\server\share\file or //server/share/file
 * - Extended drive: \\?\C:\dir\file
 * - Extended UNC: \\?\UNC\server\share\file
 * - Rejects single-rooted (\file or /file), drive-relative (C:file), device namespaces (\\.\),
 *   incomplete UNC (\\server or \\server\share), empty input, and embedded NUL.
 *
 * POSIX grammar:
 * - Standard absolute path (starts with /), non-empty, and free of embedded NUL.
 * Exact whitespace is preserved; no silent trimming is performed.
 */
export function isFullyQualifiedRoslynHelperPath(
  candidatePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (typeof candidatePath !== "string" || !candidatePath || candidatePath.includes("\0")) {
    return false;
  }

  if (platform === "win32") {
    // Extended-length paths
    if (candidatePath.startsWith("\\\\?\\")) {
      const rest = candidatePath.slice(4);
      if (/^[a-zA-Z]:[\\/].+$/.test(rest)) {
        return true;
      }
      if (/^UNC[\\/][^\\/\s]+[\\/][^\\/\s]+[\\/].+$/.test(rest)) {
        return true;
      }
      return false; // ambiguous or device namespaces (\\.\, Volume{}, etc.)
    }

    // Device namespace \\.\ is explicitly rejected
    if (candidatePath.startsWith("\\\\.\\")) {
      return false;
    }

    // Standard drive-absolute: e.g. C:\dir\file or C:/dir/file
    if (/^[a-zA-Z]:[\\/].+$/.test(candidatePath)) {
      return true;
    }

    // Standard complete UNC: e.g. \\server\share\file or //server/share/file
    if (/^(\\\\|\/\/)[^\\/\s]+[\\/][^\\/\s]+[\\/].+$/.test(candidatePath)) {
      return true;
    }

    return false;
  }

  // POSIX: must begin with '/'
  return candidatePath.startsWith("/") && candidatePath.length > 1;
}

export interface RoslynHelperOverrideReadResult {
  value?: string;
  conflict?: boolean;
}

/**
 * Reads OPENAGENTGRAPH_ROSLYN_HELPER_PATH from environment preserving Windows case-insensitivity.
 * If env is a plain object with multiple conflicting case-variant keys, reports conflict: true
 * rather than arbitrarily choosing by enumeration order.
 */
export function readRoslynHelperOverrideFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): RoslynHelperOverrideReadResult {
  if (platform === "win32") {
    // Native process.env is a case-insensitive proxy on Windows.
    // If env is a plain record or contains distinct case-variant keys, check for conflicts.
    const targetUpper = OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV.toUpperCase();
    const matchingKeys: string[] = [];
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === targetUpper && env[key] !== undefined) {
        matchingKeys.push(key);
      }
    }
    if (matchingKeys.length === 0) {
      const val = env[OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV];
      return { value: val !== undefined ? val : undefined };
    }
    const distinctValues = new Set(matchingKeys.map((k) => env[k]));
    if (distinctValues.size > 1) {
      return { conflict: true };
    }
    return { value: env[matchingKeys[0]!] };
  }

  // POSIX: case-sensitive exact match
  const val = env[OPENAGENTGRAPH_ROSLYN_HELPER_PATH_ENV];
  return { value: val !== undefined ? val : undefined };
}

/**
 * Synchronous candidate description helper.
 * Returns candidate descriptions (not validated execution evidence).
 * Automatic selection uses ONLY the kernel-relative Release candidate.
 * CWD candidates and Debug fallback are excised.
 */
export function resolveRoslynHelperDllCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const overrideResult = readRoslynHelperOverrideFromEnv(env);
  if (overrideResult.conflict) {
    return [];
  }
  if (overrideResult.value !== undefined) {
    return [overrideResult.value];
  }
  return [
    path.resolve(__dirname, "../../../scanner-tools/roslyn-helper/bin/Release/net8.0/RoslynHelper.dll"),
  ];
}

/**
 * Validates a candidate leaf path using lstat:
 * - Must be an existing regular file (isFile === true)
 * - Must NOT be a symbolic link (isSymbolicLink === true is rejected)
 *
 * Limitation note: Leaf lstat validation does not provide handle-bound identity,
 * binary attestation, or a race-free launch. An unavoidable TOCTOU (check-to-exec)
 * window exists before dotnet exec spawn under the stated installation/operator trust model.
 */
export async function validateRoslynHelperLeaf(filePath: string): Promise<{ valid: boolean; reason?: string }> {
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink()) {
      return { valid: false, reason: "Roslyn helper path cannot be a symbolic link." };
    }
    if (!st.isFile()) {
      return { valid: false, reason: "Roslyn helper path must be a regular file." };
    }
    return { valid: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { valid: false, reason: `Roslyn helper path is not accessible: ${message}` };
  }
}

export interface RoslynHelperLeafResolution {
  dllPath?: string;
  unavailableReason?: string;
  isOverride: boolean;
}

/**
 * Module-private resolver for a previously captured override result.
 * Accepts ONLY the captured result type — no duck-typed environment/result/string dispatch.
 */
async function resolveAndValidateRoslynHelperCaptured(
  overrideResult: RoslynHelperOverrideReadResult
): Promise<RoslynHelperLeafResolution> {
  if (overrideResult.conflict) {
    return {
      isOverride: true,
      unavailableReason: "Conflicting case-variant environment settings for OPENAGENTGRAPH_ROSLYN_HELPER_PATH.",
    };
  }

  if (overrideResult.value !== undefined) {
    const override = overrideResult.value;
    // Exact path validation without silent trimming
    if (!isFullyQualifiedRoslynHelperPath(override)) {
      return {
        isOverride: true,
        unavailableReason: "Configured OPENAGENTGRAPH_ROSLYN_HELPER_PATH must be a fully qualified path.",
      };
    }
    const leaf = await validateRoslynHelperLeaf(override);
    if (!leaf.valid) {
      return {
        isOverride: true,
        unavailableReason: leaf.reason ?? "Configured OPENAGENTGRAPH_ROSLYN_HELPER_PATH is invalid.",
      };
    }
    return {
      isOverride: true,
      dllPath: override,
    };
  }

  // Automatic candidate (reserved package-relative location)
  const autoCandidate = path.resolve(
    __dirname,
    "../../../scanner-tools/roslyn-helper/bin/Release/net8.0/RoslynHelper.dll"
  );
  const leaf = await validateRoslynHelperLeaf(autoCandidate);
  if (!leaf.valid) {
    return {
      isOverride: false,
      unavailableReason: "Roslyn helper binary not found in owned installation path.",
    };
  }
  return {
    isOverride: false,
    dllPath: autoCandidate,
  };
}

/**
 * Resolves and validates candidate helper leaf according to origin rules:
 * 1. Read OPENAGENTGRAPH_ROSLYN_HELPER_PATH once from env (defaults to process.env).
 *    Unrelated keys (e.g. value, conflict, constructor) have zero influence.
 * 2. If present: must be fully qualified regular file (no leaf symlink).
 *    If invalid/missing/directory/symlink, fails unavailable with NO automatic fallback.
 * 3. If absent: checks reserved kernel-relative installation location.
 */
export async function resolveAndValidateRoslynHelper(
  env: NodeJS.ProcessEnv = process.env
): Promise<RoslynHelperLeafResolution> {
  const capturedOverride = readRoslynHelperOverrideFromEnv(env);
  return resolveAndValidateRoslynHelperCaptured(capturedOverride);
}

export async function findRoslynHelperDllPath(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const resolution = await resolveAndValidateRoslynHelper(env);
  return resolution.dllPath;
}

export const DOTNET_ROSLYN_ANALYZER_ID = "dotnet-roslyn";
export const DEFAULT_ROSLYN_HELPER_BUILD_TIMEOUT_MS = 120_000;
const DOTNET_PROBE_TIMEOUT_MS = 5_000;

export function resolveRoslynHelperProjectPath() {
  return path.resolve(__dirname, "../../../scanner-tools/roslyn-helper/RoslynHelper.csproj");
}

export function buildRoslynAnalyzerAvailability(
  input: Partial<GraphAnalyzerAvailability> & Pick<GraphAnalyzerAvailability, "status">
) {
  return buildGraphAnalyzerAvailability({
    ...input,
    id: input.id ?? DOTNET_ROSLYN_ANALYZER_ID,
    label: input.label ?? "C# Roslyn semantic analyzer",
    ecosystemId: input.ecosystemId ?? "dotnet",
    tierContribution: input.tierContribution ?? "T0",
    mode: input.mode ?? "semantic",
    requiredRuntime: input.requiredRuntime ?? ".NET SDK (dotnet CLI)",
    setupCommandHints: input.setupCommandHints ?? [
      "dotnet build packages/backend/scanner-tools/roslyn-helper/RoslynHelper.csproj -c Release",
    ],
    buildProbeCommand: input.buildProbeCommand ?? "dotnet build scanner-tools/roslyn-helper/RoslynHelper.csproj -c Release",
    autoBuildCapable: input.autoBuildCapable ?? true,
    timeoutMs: input.timeoutMs ?? 30_000,
    maxOutputBytes: input.maxOutputBytes ?? 2_000_000,
  });
}

export async function probeDotNetSdkAvailability() {
  return new Promise<{ available: boolean; reason?: string }>((resolve) => {
    const child = spawn("dotnet", ["--version"], {
      stdio: ["ignore", "ignore", "pipe"],
      env: createContainedDotnetEnvironment(process.env),
    });
    let stderr = "";
    let settled = false;
    const finish = (result: { available: boolean; reason?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ available: false, reason: "dotnet CLI probe timed out." });
    }, DOTNET_PROBE_TIMEOUT_MS);
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", () => finish({ available: false, reason: "dotnet CLI unavailable." }));
    child.on("close", (code) => {
      if (code === 0) finish({ available: true });
      else finish({ available: false, reason: stderr.trim() || "dotnet CLI unavailable." });
    });
  });
}

export async function buildRoslynHelper(input: { timeoutMs?: number } = {}) {
  const timeoutMs = input.timeoutMs ?? DEFAULT_ROSLYN_HELPER_BUILD_TIMEOUT_MS;
  const projectPath = resolveRoslynHelperProjectPath();
  const startedAt = Date.now();

  try {
    await fs.access(projectPath);
  } catch {
    return {
      succeeded: false as const,
      durationMs: Date.now() - startedAt,
      reason: "Roslyn helper project file not found.",
    };
  }

  const projectDir = path.dirname(projectPath);
  const result = await runAnalyzerHelper({
    run: {
      command: ["dotnet", "build", projectPath, "-c", "Release", "--nologo", "--no-restore", "-v", "q"],
      workspaceRoot: projectDir,
      limits: { timeoutMs },
    },
  });

  if (result.timedOut) {
    return {
      succeeded: false as const,
      durationMs: result.durationMs,
      reason: result.error ?? `Roslyn helper build timed out after ${timeoutMs}ms.`,
    };
  }
  if (result.ok) {
    return { succeeded: true as const, durationMs: result.durationMs };
  }

  const detail = (result.stderr || result.stdout).trim().split("\n").filter(Boolean).slice(-3).join(" ");
  return {
    succeeded: false as const,
    durationMs: result.durationMs,
    reason: detail || result.error || "Roslyn helper build failed.",
  };
}

/**
 * Documented compatibility no-op.
 * In M1-B, enabled preparation results are not cached to prevent stale positive
 * hits upon file deletion or override changes.
 */
export function resetRoslynHelperPreparedCache(): void {
  // no-op in M1-B
}

export async function ensureRoslynHelperPrepared(input: {
  autoBuild?: boolean;
  buildTimeoutMs?: number;
  forceRefresh?: boolean;
} = {}) {
  // Capture override once at entry before any awaits; carry immutable choice across async boundary
  const capturedOverride = readRoslynHelperOverrideFromEnv(process.env);
  const autoBuild = input.autoBuild ?? false;

  const resolution = await resolveAndValidateRoslynHelperCaptured(capturedOverride);

  if (resolution.dllPath) {
    const dotnet = await probeDotNetSdkAvailability();
    if (!dotnet.available) {
      return {
        availability: buildRoslynAnalyzerAvailability({
          status: "unavailable",
          fallbackReason: dotnet.reason ?? "dotnet CLI unavailable.",
        }),
      };
    }
    return {
      availability: buildRoslynAnalyzerAvailability({ status: "enabled" }),
      dllPath: resolution.dllPath,
    };
  }

  // Helper binary not found or invalid
  // Invalid present override NEVER triggers automatic setup
  if (resolution.isOverride || !autoBuild) {
    return {
      availability: buildRoslynAnalyzerAvailability({
        status: "unavailable",
        fallbackReason: resolution.unavailableReason ?? "Roslyn helper binary not found.",
      }),
    };
  }

  // Automatic candidate missing AND explicit autoBuild: true requested
  const dotnet = await probeDotNetSdkAvailability();
  if (!dotnet.available) {
    return {
      availability: buildRoslynAnalyzerAvailability({
        status: "unavailable",
        fallbackReason: dotnet.reason ?? "dotnet CLI unavailable.",
      }),
    };
  }

  const build = await buildRoslynHelper({ timeoutMs: input.buildTimeoutMs });
  if (!build.succeeded) {
    return {
      availability: buildRoslynAnalyzerAvailability({
        status: "unavailable",
        fallbackReason: build.reason ?? "Roslyn helper build failed.",
        durationMs: build.durationMs,
      }),
    };
  }

  const recheck = await resolveAndValidateRoslynHelperCaptured(capturedOverride);
  if (!recheck.dllPath) {
    return {
      availability: buildRoslynAnalyzerAvailability({
        status: "unavailable",
        fallbackReason: "Roslyn helper build completed but DLL was not found.",
        durationMs: build.durationMs,
      }),
    };
  }

  return {
    availability: buildRoslynAnalyzerAvailability({
      status: "enabled",
      preparedAt: new Date().toISOString(),
      durationMs: build.durationMs,
    }),
    dllPath: recheck.dllPath,
  };
}