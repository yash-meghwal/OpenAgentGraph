/**
 * Pure helpers for gate-check-disposable verification wrapper (test-importable).
 * No process.exit, no live SQLite open.
 */
import path from "node:path";

/** Reject missing, empty, whitespace-only, and the string tokens "undefined"/"null". */
export function isBadPathToken(value) {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string") return true;
  const t = value.trim();
  if (!t) return true;
  if (t === "undefined" || t === "null") return true;
  return false;
}

/**
 * Normalize a path for containment checks (realpath when available).
 * @param {string} p
 * @param {(p: string) => string} [realpathSync]
 */
export function normalizePathForCompare(p, realpathSync) {
  if (isBadPathToken(p)) {
    throw new Error("path token is missing or invalid (undefined/null/empty)");
  }
  let resolved = path.resolve(p);
  if (typeof realpathSync === "function") {
    try {
      resolved = realpathSync(resolved);
    } catch {
      // Path may not exist yet (e.g. proposed temp parent); keep resolved.
    }
  }
  // Windows: compare case-insensitively via lowercasing for containment only.
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * True if `candidate` is equal to or strictly inside `root`.
 * Pure path logic — used to reject temp roots under repo/live data before mkdtemp.
 */
export function isPathEqualOrInside(candidate, root, realpathSync) {
  const c = normalizePathForCompare(candidate, realpathSync);
  const r = normalizePathForCompare(root, realpathSync);
  if (c === r) return true;
  const sep = path.sep;
  // After lowercasing on Windows, use platform sep.
  const prefix = r.endsWith(sep) ? r : r + sep;
  return c.startsWith(prefix);
}

/**
 * Validate that an OS temp root is safe for disposable workspaces.
 * Must not equal or sit inside repoRoot or liveBackendData.
 *
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function validateTempRoot(tempRoot, repoRoot, liveBackendData, realpathSync) {
  if (isBadPathToken(tempRoot)) {
    return { ok: false, error: "temp root is missing or invalid (undefined/null/empty)" };
  }
  if (isBadPathToken(repoRoot) || isBadPathToken(liveBackendData)) {
    return { ok: false, error: "repo root or live data path is invalid" };
  }
  try {
    if (isPathEqualOrInside(tempRoot, liveBackendData, realpathSync)) {
      return {
        ok: false,
        error: "temp root is equal to or under live packages/backend/data",
      };
    }
    if (isPathEqualOrInside(tempRoot, repoRoot, realpathSync)) {
      return {
        ok: false,
        error: "temp root is equal to or under the repository root",
      };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return { ok: true };
}

/**
 * Validate a directory created by mkdtemp before creating children.
 * @returns {{ ok: true, realPath: string } | { ok: false, error: string }}
 */
export function validateCreatedTempDir(createdDir, repoRoot, liveBackendData, realpathSync) {
  if (isBadPathToken(createdDir)) {
    return { ok: false, error: "created temp dir path is invalid" };
  }
  let realPath = path.resolve(createdDir);
  if (typeof realpathSync === "function") {
    try {
      realPath = realpathSync(realPath);
    } catch (err) {
      return {
        ok: false,
        error: `created temp dir is not resolvable: ${err instanceof Error ? err.message : err}`,
      };
    }
  }
  const check = validateTempRoot(realPath, repoRoot, liveBackendData, realpathSync);
  if (!check.ok) {
    return { ok: false, error: `created temp dir rejected: ${check.error}` };
  }
  return { ok: true, realPath };
}

/**
 * Bounded CLI grammar for the production-facing wrapper:
 *   [--mode hard|warn] [--allow-empty] [--keep-temp] [--help|-h]
 */
export function parseWrapperArgs(argv) {
  const options = {
    mode: "hard",
    allowEmpty: true,
    keepTemp: false,
    help: false,
  };
  let modeSeen = false;
  let allowEmptySeen = false;
  let keepTempSeen = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    if (arg === "--mode") {
      if (modeSeen) {
        return { ok: false, error: "duplicate --mode is not allowed" };
      }
      modeSeen = true;
      const mode = argv[i + 1];
      if (mode === undefined || mode.startsWith("--")) {
        return { ok: false, error: "--mode requires a value (hard|warn)" };
      }
      if (isBadPathToken(mode) || (mode !== "hard" && mode !== "warn")) {
        return { ok: false, error: "--mode must be hard or warn" };
      }
      options.mode = mode;
      i += 1;
      continue;
    }

    if (arg === "--allow-empty") {
      if (allowEmptySeen) {
        return { ok: false, error: "duplicate --allow-empty is not allowed" };
      }
      allowEmptySeen = true;
      options.allowEmpty = true;
      continue;
    }

    if (
      arg === "--data-dir" ||
      arg === "--datadir" ||
      arg.startsWith("--data-dir=") ||
      arg.startsWith("--datadir=")
    ) {
      return {
        ok: false,
        error:
          "rejecting --data-dir: disposable DATA_DIR is owned exclusively by this wrapper",
      };
    }

    if (arg === "--no-allow-empty") {
      return {
        ok: false,
        error:
          "rejecting --no-allow-empty: this verification command is fixed to empty-gate allow-empty",
      };
    }

    if (arg === "--gate-js" || arg.startsWith("--gate-js=")) {
      return {
        ok: false,
        error: "rejecting --gate-js: gate binary path is fixed to packages/backend/dist/cli/gate.js",
      };
    }

    if (arg === "--repo-root" || arg.startsWith("--repo-root=")) {
      return {
        ok: false,
        error: "rejecting --repo-root: repository root is fixed relative to this script",
      };
    }

    if (arg === "--keep-temp") {
      if (keepTempSeen) {
        return { ok: false, error: "duplicate --keep-temp is not allowed" };
      }
      keepTempSeen = true;
      options.keepTemp = true;
      continue;
    }

    if (arg.startsWith("-")) {
      return { ok: false, error: `unknown option: ${arg}` };
    }

    return { ok: false, error: `unexpected positional argument: ${arg}` };
  }

  return { ok: true, options };
}

/**
 * Classify spawnSync-like result for success/failure.
 * Success requires: no error, status === 0, no signal, not timed out.
 */
export function classifySpawnResult(result) {
  if (!result || typeof result !== "object") {
    return { ok: false, reason: "missing spawn result" };
  }
  if (result.error) {
    return {
      ok: false,
      reason: `spawn error: ${result.error.message || String(result.error)}`,
    };
  }
  if (result.timedOut === true) {
    return { ok: false, reason: "child timed out" };
  }
  if (result.signal) {
    return { ok: false, reason: `child terminated by signal: ${result.signal}` };
  }
  if (result.status === null || result.status === undefined) {
    return { ok: false, reason: "child status is null (signal or incomplete termination)" };
  }
  if (result.status !== 0) {
    return { ok: false, reason: `child exited with status ${result.status}` };
  }
  return { ok: true };
}

export const DEFAULT_GATE_CHILD_TIMEOUT_MS = 60_000;

/**
 * Injectable lifecycle for disposable gate verification (Blocker D).
 * Never calls process.exit. Caller sets exitCode from return value.
 *
 * deps:
 *  - getTempRoot(): string
 *  - mkdtempSync(prefix): string
 *  - mkdirSync(p, opts)
 *  - rmSync(p, opts)
 *  - realpathSync?(p): string
 *  - snapshotLive(): { artifacts: Array }
 *  - snapshotsEqual(a,b): boolean
 *  - spawnGate(args, env): spawn-like result
 *  - log(line): void
 *  - nodeExecutable, gateJs, repoRoot, liveData
 *
 * @returns {{ exitCode: number, okLinePrinted: boolean, afterSnapshotRan: boolean, cleanupRan: boolean, tempParent: string|null, messages: string[] }}
 */
export function runDisposableGateLifecycle(options, deps) {
  const messages = [];
  const log = (line) => {
    messages.push(line);
    if (typeof deps.log === "function") deps.log(line);
  };

  let tempParent = null;
  let afterSnapshotRan = false;
  let cleanupRan = false;
  let okLinePrinted = false;
  let result = null;
  let spawnError = null;
  let cleanupError = null;
  let lifecycleError = null;
  let before = null;

  const finish = (exitCode) => ({
    exitCode,
    okLinePrinted,
    afterSnapshotRan,
    cleanupRan,
    tempParent,
    messages,
    result,
    cleanupError,
    lifecycleError,
  });

  try {
    before = deps.snapshotLive();
    log(`BEFORE_SNAP:${typeof deps.formatSnap === "function" ? deps.formatSnap(before) : ""}`);

    const tempRootCheck = validateTempRoot(
      deps.getTempRoot(),
      deps.repoRoot,
      deps.liveData,
      deps.realpathSync
    );
    if (!tempRootCheck.ok) {
      lifecycleError = tempRootCheck.error;
      log(`ERROR:${tempRootCheck.error}`);
    } else {
      const prefix = path.join(deps.getTempRoot(), "oag-gate-verify-");
      tempParent = deps.mkdtempSync(prefix);

      const createdCheck = validateCreatedTempDir(
        tempParent,
        deps.repoRoot,
        deps.liveData,
        deps.realpathSync
      );
      if (!createdCheck.ok) {
        lifecycleError = createdCheck.error;
        log(`ERROR:${createdCheck.error}`);
      } else {
        const disposableDataDir = path.join(tempParent, "data");
        deps.mkdirSync(disposableDataDir, { recursive: true });

        const dataCheck = validateCreatedTempDir(
          disposableDataDir,
          deps.repoRoot,
          deps.liveData,
          deps.realpathSync
        );
        if (!dataCheck.ok) {
          lifecycleError = dataCheck.error;
          log(`ERROR:${dataCheck.error}`);
        } else {
          const gateArgs = [
            deps.gateJs,
            "--mode",
            options.mode,
            "--data-dir",
            disposableDataDir,
          ];
          if (options.allowEmpty) gateArgs.push("--allow-empty");

          log(`DISPOSABLE:${disposableDataDir}`);

          const childEnv = { ...(deps.env || {}), DATA_DIR: disposableDataDir };
          delete childEnv.VITEST;

          try {
            result = deps.spawnGate(gateArgs, childEnv);
          } catch (err) {
            spawnError = err;
            result = {
              error: err instanceof Error ? err : new Error(String(err)),
              status: null,
              signal: null,
              timedOut: false,
            };
          }
          if (result?.stdout) log(`CHILD_OUT:${String(result.stdout)}`);
          if (result?.stderr) log(`CHILD_ERR:${String(result.stderr)}`);
        }
      }
    }
  } catch (err) {
    lifecycleError = err instanceof Error ? err.message : String(err);
    log(`ERROR:lifecycle error: ${lifecycleError}`);
  }

  // After-snapshot and cleanup are separated so cleanup always runs even if snapshot throws.
  let after = null;
  let afterSnapshotError = null;

  try {
    after = deps.snapshotLive();
    afterSnapshotRan = true;
    log(`AFTER_SNAP:${typeof deps.formatSnap === "function" ? deps.formatSnap(after) : ""}`);
  } catch (err) {
    afterSnapshotError = err instanceof Error ? err : new Error(String(err));
    log(`FAIL:after-snapshot:${afterSnapshotError.message}`);
  }

  // Cleanup always attempted when temp exists (unless keepTemp), independent of snapshot success.
  if (tempParent && !options.keepTemp) {
    try {
      deps.rmSync(tempParent, { recursive: true, force: true });
      cleanupRan = true;
      log("CLEANUP:removed");
    } catch (err) {
      cleanupError = err instanceof Error ? err : new Error(String(err));
      cleanupRan = true; // attempted
      log(`CLEANUP:failed:${cleanupError.message}`);
    }
  } else if (tempParent && options.keepTemp) {
    cleanupRan = false;
    log(`CLEANUP:kept:${tempParent}`);
  } else {
    cleanupRan = true; // nothing to clean
  }

  // Failure precedence: live mismatch (if after snap exists) > after-snap error > lifecycle >
  // spawn > child classification > cleanup. Both snapshot and cleanup failures are reported.
  if (afterSnapshotError && cleanupError) {
    log(
      `FAIL:both:after-snapshot=${afterSnapshotError.message}; cleanup=${cleanupError.message}`
    );
    return finish(1);
  }

  if (afterSnapshotError) {
    return finish(1);
  }

  // Live mismatch takes precedence over child success when after snapshot is available.
  if (before && after && !deps.snapshotsEqual(before, after)) {
    log("FAIL:repository DB/WAL/SHM changed during verification");
    return finish(1);
  }

  if (lifecycleError) {
    log(`FAIL:${lifecycleError}`);
    return finish(1);
  }

  if (spawnError) {
    log(`FAIL:spawn:${spawnError.message || spawnError}`);
    return finish(1);
  }

  const classified = classifySpawnResult(result ?? { status: null });
  if (!classified.ok) {
    log(`FAIL:child:${classified.reason}`);
    return finish(1);
  }

  if (cleanupError) {
    log(`FAIL:cleanup:${cleanupError.message || cleanupError}`);
    return finish(1);
  }

  okLinePrinted = true;
  log(
    "gate-check-disposable: OK — repository openagentgraph.db* unchanged; disposable gate succeeded."
  );
  return finish(0);
}
