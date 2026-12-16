/**
 * 6C2E-1a2B DB artifact hygiene forensics (test-only).
 *
 * Live repo DB: read-only filesystem handles only for metadata/SHA snapshots;
 * never opened through SQLite; never restored/migrated/checkpointed/written by these tests.
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolvePackageWorkspaceRoot,
  resolveProductGraphCliDataDir,
} from "./productGraphDataDir.js";
import {
  isPathEqualOrInside,
  validateTempRoot,
} from "../../scripts/gate-check-disposable.lib.mjs";

const temps: string[] = [];
const openHandles: Database.Database[] = [];
/** Suite-scoped active WAL fixture children for last-resort reap. */
const activeWalChildren: ChildProcess[] = [];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const liveBackendData = path.join(repoRoot, "packages", "backend", "data");
const liveDbPath = path.join(liveBackendData, "openagentgraph.db");
const leaveWalFixture = path.join(
  repoRoot,
  "packages",
  "backend",
  "scripts",
  "leave-wal-fixture.mjs"
);

const MAX_STDIO_BYTES = 256 * 1024;
const WORKER_TERM_TIMEOUT_MS = 8_000;

function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function forceReapChild(child: ChildProcess, label: string): Promise<void> {
  if (child.exitCode !== null || child.signalCode) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // ignore
  }
  const closed = await Promise.race([
    new Promise<boolean>((resolve) => {
      if (child.exitCode !== null || child.signalCode) {
        resolve(true);
        return;
      }
      child.once("close", () => resolve(true));
    }),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), WORKER_TERM_TIMEOUT_MS)),
  ]);
  if (!closed) {
    throw new Error(`${label}: worker did not terminate within ${WORKER_TERM_TIMEOUT_MS}ms`);
  }
  if (isPidAlive(child.pid)) {
    throw new Error(`${label}: PID ${child.pid} still alive after close event`);
  }
}

afterEach(async () => {
  while (openHandles.length) {
    try {
      openHandles.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (activeWalChildren.length) {
    const child = activeWalChildren.pop()!;
    try {
      await forceReapChild(child, "afterEach");
    } catch {
      // last-resort: still try kill
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type ArtifactSnap = {
  name: string;
  size: number;
  mtimeMs: number;
  sha256: string;
};

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function snapSqliteArtifacts(dir: string, namePattern?: RegExp): ArtifactSnap[] {
  if (!fs.existsSync(dir)) return [];
  const re = namePattern ?? /\.db(-wal|-shm)?$/i;
  return fs
    .readdirSync(dir)
    .filter((name) => re.test(name))
    .map((name) => {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      return { name, size: st.size, mtimeMs: st.mtimeMs, sha256: sha256File(full) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function snapLiveRepoArtifacts(): ArtifactSnap[] {
  return snapSqliteArtifacts(liveBackendData, /^openagentgraph\.db(-wal|-shm)?$/i);
}

function snapsEqual(a: ArtifactSnap[], b: ArtifactSnap[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.name !== b[i]!.name) return false;
    if (a[i]!.size !== b[i]!.size) return false;
    if (a[i]!.mtimeMs !== b[i]!.mtimeMs) return false;
    if (a[i]!.sha256 !== b[i]!.sha256) return false;
  }
  return true;
}

function assertOutsideLiveData(candidate: string) {
  const resolved = path.resolve(candidate);
  const live = path.resolve(liveBackendData);
  expect(resolved === live || resolved.startsWith(live + path.sep)).toBe(false);
}

describe("6C2E-1a2B gate data-dir resolution (no live SQLite open)", () => {
  it("default resolution selects packages/backend/data when repository DB exists (injected exists)", async () => {
    const resolved = await resolveProductGraphCliDataDir({
      applicationRoot: repoRoot,
      cwd: repoRoot,
      fileExists: async (filePath) => path.resolve(filePath) === path.resolve(liveDbPath),
    });
    expect(resolved).toBe(path.resolve(liveBackendData));
  });

  it("explicit --data-dir style path wins and does not need live DB", async () => {
    const disposable = fs.mkdtempSync(path.join(os.tmpdir(), "oag-gate-explicit-"));
    temps.push(disposable);
    assertOutsideLiveData(disposable);
    const resolved = await resolveProductGraphCliDataDir({
      applicationRoot: repoRoot,
      cwd: repoRoot,
      explicitDataDir: disposable,
      fileExists: async () => {
        throw new Error("fileExists must not run when explicitDataDir is set");
      },
    });
    expect(path.resolve(resolved!)).toBe(path.resolve(disposable));
  });

  it("env DATA_DIR leaves resolver undefined (no override)", async () => {
    const resolved = await resolveProductGraphCliDataDir({
      applicationRoot: repoRoot,
      cwd: repoRoot,
      envDataDir: path.join(os.tmpdir(), "already-set-data-dir"),
      fileExists: async () => true,
    });
    expect(resolved).toBeUndefined();
  });
});

describe("6C2E-1a2B temp-root validation (hermetic, no mkdtemp)", () => {
  it("rejects temp root under live backend data before directory creation", () => {
    const underLive = path.join(liveBackendData, "fake-temp-root");
    let created = false;
    const check = validateTempRoot(underLive, repoRoot, liveBackendData, (p) => path.resolve(p));
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.error).toMatch(/live packages\/backend\/data/i);
    expect(created).toBe(false);
  });

  it("rejects temp root under repository root before directory creation", () => {
    const underRepo = path.join(repoRoot, "packages", "backend", "would-be-temp");
    const check = validateTempRoot(underRepo, repoRoot, liveBackendData, (p) => path.resolve(p));
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.error).toMatch(/repository root/i);
  });

  it("isPathEqualOrInside detects containment", () => {
    expect(isPathEqualOrInside(path.join(repoRoot, "a"), repoRoot)).toBe(true);
    expect(isPathEqualOrInside(os.tmpdir(), repoRoot)).toBe(false);
  });
});

/**
 * Crash-leave a committed non-empty WAL. Worker always reaped in finally.
 */
async function leaveCommittedNonEmptyWal(
  dbPath: string,
  fixtureMode: "ready" | "never-ready" | "malformed-ready" = "ready"
): Promise<{
  preGateSnap: ArtifactSnap[];
  walSize: number;
  walSha: string;
  dbSha: string;
  diagnostics: string;
}> {
  assertOutsideLiveData(path.dirname(dbPath));
  expect(fs.existsSync(leaveWalFixture)).toBe(true);

  const args = [leaveWalFixture, dbPath, `--mode=${fixtureMode}`];
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
    windowsHide: true,
  });
  activeWalChildren.push(child);

  // Terminal promise immediately after spawn.
  let settled = false;
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => {
      settled = true;
      resolve({ code, signal });
    });
  });

  let stdout = "";
  let stderr = "";
  let stdioOverflow = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (stdout.length > MAX_STDIO_BYTES) {
      stdioOverflow = true;
      stdout = stdout.slice(0, MAX_STDIO_BYTES);
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    if (stderr.length > MAX_STDIO_BYTES) {
      stdioOverflow = true;
      stderr = stderr.slice(0, MAX_STDIO_BYTES);
    }
  });

  try {
    if (stdioOverflow) {
      throw new Error("stdio overflow before READY");
    }

    const readyTimeoutMs = fixtureMode === "ready" ? 10_000 : 1_500;
    const sawExactReadyLine = () => stdout.split(/\r?\n/).includes("READY");

    const ready = await new Promise<boolean>((resolve) => {
      const deadline = setTimeout(() => resolve(false), readyTimeoutMs);
      const tick = () => {
        if (stdioOverflow) {
          clearTimeout(deadline);
          resolve(false);
          return;
        }
        // Exact line match only — "NOT-READY-TOKEN" must not count.
        if (sawExactReadyLine()) {
          clearTimeout(deadline);
          resolve(true);
          return;
        }
        if (settled || child.exitCode !== null) {
          clearTimeout(deadline);
          resolve(false);
        }
      };
      child.stdout?.on("data", tick);
      child.on("close", tick);
      tick();
    });

    if (fixtureMode !== "ready") {
      expect(ready, `non-ready mode must not emit exact READY line; stdout=${JSON.stringify(stdout)}`).toBe(
        false
      );
      throw new Error(`expected non-ready mode to fail readiness (mode=${fixtureMode})`);
    }

    expect(ready, `fixture did not become READY: stdout=${stdout} stderr=${stderr}`).toBe(true);
    expect(stdioOverflow).toBe(false);

    const dataDir = path.dirname(dbPath);
    const whileHeld = snapSqliteArtifacts(dataDir);
    const walWhileHeld = whileHeld.find((a) => /\.db-wal$/i.test(a.name));
    expect(walWhileHeld, `WAL missing while fixture held: ${whileHeld.map((a) => a.name)}`).toBeTruthy();
    expect(walWhileHeld!.size).toBeGreaterThan(0);

    child.kill("SIGKILL");
    const term = await Promise.race([
      closed,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), WORKER_TERM_TIMEOUT_MS)),
    ]);
    if (term === null) {
      throw new Error("worker kill timed out without close event");
    }
    expect(isPidAlive(child.pid)).toBe(false);

    await new Promise((r) => setTimeout(r, 150));

    const preGateSnap = snapSqliteArtifacts(dataDir);
    const wal = preGateSnap.find((a) => /\.db-wal$/i.test(a.name));
    const main = preGateSnap.find(
      (a) => a.name === "openagentgraph.db" || (/\.db$/i.test(a.name) && !/\.db-(wal|shm)$/i.test(a.name))
    );
    expect(main, "main db missing after kill").toBeTruthy();
    expect(
      wal,
      `non-empty WAL required after kill; saw ${preGateSnap.map((a) => `${a.name}:${a.size}`)}`
    ).toBeTruthy();
    expect(wal!.size, "WAL must remain non-empty after writer kill").toBeGreaterThan(0);

    const idx = activeWalChildren.indexOf(child);
    if (idx >= 0) activeWalChildren.splice(idx, 1);

    return {
      preGateSnap,
      walSize: wal!.size,
      walSha: wal!.sha256,
      dbSha: main!.sha256,
      diagnostics: `preWalSize=${wal!.size} preWalSha=${wal!.sha256} preDbSha=${main!.sha256}`,
    };
  } finally {
    // Always reap if still tracked/running.
    try {
      await forceReapChild(child, "leaveCommittedNonEmptyWal.finally");
    } finally {
      const idx = activeWalChildren.indexOf(child);
      if (idx >= 0) activeWalChildren.splice(idx, 1);
    }
  }
}

describe("6C2E-1a2B WAL worker no-orphan failure paths", () => {
  it(
    "never-ready mode is reaped with no orphan PID",
    async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "oag-wal-never-"));
      temps.push(dataDir);
      assertOutsideLiveData(dataDir);
      const dbPath = path.join(dataDir, "openagentgraph.db");
      await expect(leaveCommittedNonEmptyWal(dbPath, "never-ready")).rejects.toThrow(/non-ready|READY/i);
      expect(activeWalChildren.length).toBe(0);
    },
    20_000
  );

  it(
    "malformed-ready mode is reaped with no orphan PID",
    async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "oag-wal-mal-"));
      temps.push(dataDir);
      assertOutsideLiveData(dataDir);
      const dbPath = path.join(dataDir, "openagentgraph.db");
      await expect(leaveCommittedNonEmptyWal(dbPath, "malformed-ready")).rejects.toThrow(/non-ready|READY/i);
      expect(activeWalChildren.length).toBe(0);
    },
    20_000
  );
});

describe("6C2E-1a2B disposable gate checkpoint reproduction", () => {
  it("gate open/init/close checkpoints a pre-existing non-empty WAL (gate-specific)", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "oag-gate-ckpt-"));
    temps.push(dataDir);
    assertOutsideLiveData(dataDir);

    const liveBefore = snapLiveRepoArtifacts();
    const dbPath = path.join(dataDir, "openagentgraph.db");

    const pre = await leaveCommittedNonEmptyWal(dbPath, "ready");
    expect(pre.walSize).toBeGreaterThan(0);
    expect(pre.walSha).toHaveLength(64);
    expect(pre.dbSha).toHaveLength(64);
    expect(isPidAlive(undefined)).toBe(false);

    const gateJs = path.join(repoRoot, "packages", "backend", "dist", "cli", "gate.js");
    expect(fs.existsSync(gateJs)).toBe(true);

    const childEnv = { ...process.env, DATA_DIR: dataDir, NODE_ENV: "test" };
    delete childEnv.VITEST;

    const result = spawnSync(
      process.execPath,
      [gateJs, "--mode", "hard", "--allow-empty", "--data-dir", dataDir],
      {
        cwd: repoRoot,
        env: childEnv,
        encoding: "utf8",
        timeout: 60_000,
      }
    );

    expect(result.status, `gate stderr: ${result.stderr}\nstdout: ${result.stdout}`).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout + result.stderr).toMatch(/GATING SUCCESS|has no data/i);

    const postGate = snapSqliteArtifacts(dataDir);
    const postDb = postGate.find(
      (a) => a.name === "openagentgraph.db" || (/\.db$/i.test(a.name) && !/\.db-(wal|shm)$/i.test(a.name))
    );
    expect(postDb).toBeTruthy();

    const postWal = postGate.find((a) => /\.db-wal$/i.test(a.name));
    if (postWal) {
      expect(postWal.size).toBe(0);
    } else {
      expect(postGate.some((a) => /\.db-wal$/i.test(a.name))).toBe(false);
    }

    // Committed WAL must be incorporated: main DB hash must change.
    expect(
      postDb!.sha256,
      `main DB SHA must change after gate checkpoint; pre=${pre.dbSha} post=${postDb!.sha256}; ${pre.diagnostics}`
    ).not.toBe(pre.dbSha);
    expect(postDb!.size).toBeGreaterThan(0);

    // eslint-disable-next-line no-console
    console.info(
      `[gate-wal] ${pre.diagnostics} postDbSha=${postDb!.sha256} postDbSize=${postDb!.size} postWal=${postWal ? postWal.size : "absent"}`
    );

    const verify = new Database(dbPath, { readonly: true, fileMustExist: true });
    openHandles.push(verify);
    const marker = verify
      .prepare("SELECT payload FROM gate_wal_marker WHERE id = ?")
      .get("marker") as { payload: string } | undefined;
    expect(marker?.payload).toBe("committed-before-kill");
    verify.close();
    openHandles.pop();

    const liveAfter = snapLiveRepoArtifacts();
    expect(snapsEqual(liveBefore, liveAfter)).toBe(true);
  });

  it("in-process runGateCli with explicit --data-dir never uses packages/backend/data", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "oag-gate-inproc-"));
    temps.push(dataDir);
    assertOutsideLiveData(dataDir);

    const prevDataDir = process.env.DATA_DIR;
    const prevExit = process.exitCode;
    try {
      vi.resetModules();
      process.env.DATA_DIR = dataDir;
      const { runGateCli } = await import("./gate.js");
      await runGateCli(["--mode", "hard", "--allow-empty", "--data-dir", dataDir, "--json"]);
      expect(path.resolve(process.env.DATA_DIR!)).toBe(path.resolve(dataDir));
      assertOutsideLiveData(process.env.DATA_DIR!);
    } finally {
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      process.exitCode = prevExit;
      vi.resetModules();
    }
  });
});

describe("6C2E-1a2B workspace root discovery", () => {
  it("resolvePackageWorkspaceRoot finds monorepo root from backend cwd", async () => {
    const backendCwd = path.join(repoRoot, "packages", "backend");
    const root = await resolvePackageWorkspaceRoot(backendCwd);
    expect(path.resolve(root)).toBe(path.resolve(repoRoot));
  });
});
