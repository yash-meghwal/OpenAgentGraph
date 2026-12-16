/**
 * Regression tests for gate-check-disposable strict CLI, path validation, classifier,
 * and injected lifecycle (spawned-child failure cleanup).
 * Run: node --test packages/backend/scripts/gate-check-disposable.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifySpawnResult,
  isBadPathToken,
  isPathEqualOrInside,
  parseWrapperArgs,
  runDisposableGateLifecycle,
  validateTempRoot,
} from "./gate-check-disposable.lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wrapper = path.join(__dirname, "gate-check-disposable.mjs");
const repoRoot = path.resolve(__dirname, "../../..");
const liveData = path.join(repoRoot, "packages", "backend", "data");
const liveDb = path.join(liveData, "openagentgraph.db");

function snapLive() {
  if (!fs.existsSync(liveData)) return [];
  return fs
    .readdirSync(liveData)
    .filter((n) => /^openagentgraph\.db(-wal|-shm)?$/i.test(n))
    .map((name) => {
      const full = path.join(liveData, name);
      const st = fs.statSync(full);
      return { name, size: st.size, mtimeMs: st.mtimeMs };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function runWrapper(args) {
  const before = snapLive();
  const r = spawnSync(process.execPath, [wrapper, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env },
    timeout: 90_000,
  });
  const after = snapLive();
  assert.deepEqual(after, before, "live openagentgraph.db* must not change");
  return r;
}

/** Outer oag-life-root-* dirs created by this file; cleaned in afterEach. */
const outerLifeRoots = [];

function osTempRoot() {
  return path.resolve(fs.realpathSync(os.tmpdir()));
}

function disposeOuterLifeRoot(tempRoot) {
  if (!tempRoot) return;
  const abs = path.resolve(tempRoot);
  // Only delete exact registered paths under the real OS temp root with exact basename prefix.
  if (path.dirname(abs) !== osTempRoot()) return;
  if (!path.basename(abs).startsWith("oag-life-root-")) return;
  if (!fs.existsSync(abs)) return;
  fs.rmSync(abs, { recursive: true, force: true });
}

function makeLifecycleDeps(overrides = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oag-life-root-"));
  outerLifeRoots.push(tempRoot);
  const created = [];
  let liveSnap = {
    artifacts: [{ name: "openagentgraph.db", size: 1, mtimeMs: 1, sha256: "a".repeat(64) }],
  };
  const state = {
    afterSnapshotRan: false,
    cleanupPaths: [],
    mkdtempCalls: 0,
  };

  const baseDeps = {
    getTempRoot: () => tempRoot,
    mkdtempSync: (prefix) => {
      state.mkdtempCalls += 1;
      const d = fs.mkdtempSync(prefix);
      created.push(d);
      return d;
    },
    mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
    rmSync: (p, opts) => {
      state.cleanupPaths.push(p);
      fs.rmSync(p, opts);
    },
    realpathSync: (p) => fs.realpathSync(p),
    snapshotLive: () => {
      const snap = { artifacts: liveSnap.artifacts.map((a) => ({ ...a })) };
      return snap;
    },
    snapshotsEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    formatSnap: () => "snap",
    spawnGate: () => ({
      status: 0,
      signal: null,
      error: null,
      stdout: "GATING SUCCESS\n",
      stderr: "",
    }),
    log: () => {},
    env: {},
    gateJs: path.join(repoRoot, "packages", "backend", "dist", "cli", "gate.js"),
    repoRoot,
    liveData,
  };

  const deps = { ...baseDeps, ...overrides };

  // wrap snapshot to track after (works even if snapshotLive overridden)
  const origSnap = deps.snapshotLive;
  let snapCount = 0;
  deps.snapshotLive = () => {
    snapCount += 1;
    if (snapCount >= 2) state.afterSnapshotRan = true;
    return origSnap();
  };

  /** Always remove outer root; call from test finally. */
  function dispose() {
    disposeOuterLifeRoot(tempRoot);
    const idx = outerLifeRoots.indexOf(tempRoot);
    if (idx >= 0) outerLifeRoots.splice(idx, 1);
    assert.equal(
      fs.existsSync(tempRoot),
      false,
      `outer life root must be removed: ${tempRoot}`
    );
  }

  return {
    deps,
    state,
    tempRoot,
    created,
    dispose,
    setLiveSnap: (s) => {
      liveSnap = s;
    },
  };
}

afterEach(() => {
  // Last-resort: any outer roots still registered from failed tests.
  while (outerLifeRoots.length) {
    disposeOuterLifeRoot(outerLifeRoots.pop());
  }
});

describe("parseWrapperArgs — fail closed", () => {
  it("accepts empty argv with defaults", () => {
    const r = parseWrapperArgs([]);
    assert.equal(r.ok, true);
    assert.equal(r.options.mode, "hard");
  });

  it("rejects unknown option before spawn", () => {
    const r = parseWrapperArgs(["--json"]);
    assert.equal(r.ok, false);
  });

  it("rejects --data-dir path before spawn", () => {
    const r = parseWrapperArgs(["--data-dir", path.join(os.tmpdir(), "attacker")]);
    assert.equal(r.ok, false);
    assert.match(r.error, /data-dir/i);
  });

  it("rejects --data-dir=embedded form", () => {
    assert.equal(parseWrapperArgs([`--data-dir=${os.tmpdir()}`]).ok, false);
  });

  it("rejects duplicate --mode", () => {
    assert.equal(parseWrapperArgs(["--mode", "hard", "--mode", "warn"]).ok, false);
  });

  it("rejects missing --mode value", () => {
    assert.equal(parseWrapperArgs(["--mode"]).ok, false);
  });

  it("rejects --mode undefined token", () => {
    assert.equal(parseWrapperArgs(["--mode", "undefined"]).ok, false);
  });

  it("rejects --gate-js and --repo-root", () => {
    assert.equal(parseWrapperArgs(["--gate-js", "x.js"]).ok, false);
    assert.equal(parseWrapperArgs(["--repo-root", "C:\\"]).ok, false);
  });

  it("isBadPathToken catches empty/undefined/null strings", () => {
    assert.equal(isBadPathToken("undefined"), true);
    assert.equal(isBadPathToken("null"), true);
    assert.equal(isBadPathToken(os.tmpdir()), false);
  });
});

describe("validateTempRoot — reject before creation", () => {
  it("rejects temp root under live data without creating directories", () => {
    const under = path.join(liveData, "nested-temp");
    let created = false;
    const check = validateTempRoot(under, repoRoot, liveData, (p) => path.resolve(p));
    assert.equal(check.ok, false);
    assert.match(check.error, /live packages\/backend\/data/i);
    assert.equal(created, false);
    assert.equal(fs.existsSync(under), false);
  });

  it("rejects temp root under repo root", () => {
    const under = path.join(repoRoot, "would-be-tmp");
    const check = validateTempRoot(under, repoRoot, liveData, (p) => path.resolve(p));
    assert.equal(check.ok, false);
    assert.match(check.error, /repository root/i);
  });

  it("accepts OS temp when outside repo", () => {
    const check = validateTempRoot(os.tmpdir(), repoRoot, liveData, (p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    });
    assert.equal(check.ok, true);
  });

  it("isPathEqualOrInside works for containment", () => {
    assert.equal(isPathEqualOrInside(path.join(repoRoot, "x"), repoRoot), true);
  });
});

describe("classifySpawnResult", () => {
  it("status 0 without signal/error succeeds", () => {
    assert.equal(classifySpawnResult({ status: 0, signal: null, error: null }).ok, true);
  });
  it("nonzero exit fails", () => {
    assert.equal(classifySpawnResult({ status: 1 }).ok, false);
  });
  it("status null fails", () => {
    assert.equal(classifySpawnResult({ status: null }).ok, false);
  });
  it("signal termination fails", () => {
    assert.equal(classifySpawnResult({ status: null, signal: "SIGKILL" }).ok, false);
  });
  it("timeout fails", () => {
    assert.equal(classifySpawnResult({ status: null, timedOut: true }).ok, false);
  });
  it("spawn error fails", () => {
    assert.equal(classifySpawnResult({ error: new Error("ENOENT"), status: null }).ok, false);
  });
});

describe("runDisposableGateLifecycle — spawned child failure paths", () => {
  it("nonzero child exit: after-snapshot + cleanup + no OK", () => {
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: 2, signal: null, error: null, stdout: "", stderr: "fail" }),
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.equal(out.afterSnapshotRan, true);
      assert.equal(out.cleanupRan, true);
      assert.ok(out.messages.some((m) => m.startsWith("FAIL:child:")));
      for (const d of harness.created) {
        assert.equal(fs.existsSync(d), false, "temp must be cleaned");
      }
      assert.equal(harness.state.afterSnapshotRan, true);
    } finally {
      harness.dispose();
    }
  });

  it("signal termination: after-snapshot + cleanup + no OK", () => {
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: null, signal: "SIGKILL", error: null }),
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.equal(out.afterSnapshotRan, true);
      assert.equal(out.cleanupRan, true);
      assert.ok(out.messages.some((m) => /signal/i.test(m)));
      for (const d of harness.created) assert.equal(fs.existsSync(d), false);
    } finally {
      harness.dispose();
    }
  });

  it("status null: fails with cleanup", () => {
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: null, signal: null, error: null }),
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.equal(out.cleanupRan, true);
      for (const d of harness.created) assert.equal(fs.existsSync(d), false);
    } finally {
      harness.dispose();
    }
  });

  it("timeout: fails with cleanup", () => {
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: null, signal: "SIGTERM", timedOut: true, error: null }),
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.ok(out.messages.some((m) => /timed out/i.test(m)));
      for (const d of harness.created) assert.equal(fs.existsSync(d), false);
    } finally {
      harness.dispose();
    }
  });

  it("live snapshot mismatch takes precedence and remains failure", () => {
    let n = 0;
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: 0, signal: null, error: null }),
      snapshotLive: () => {
        n += 1;
        return {
          artifacts: [
            {
              name: "openagentgraph.db",
              size: n,
              mtimeMs: n,
              sha256: String(n).padStart(64, "0"),
            },
          ],
        };
      },
      snapshotsEqual: (a, b) => a.artifacts[0].sha256 === b.artifacts[0].sha256,
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.ok(out.messages.some((m) => /DB\/WAL\/SHM changed/i.test(m)));
      for (const d of harness.created) assert.equal(fs.existsSync(d), false);
    } finally {
      harness.dispose();
    }
  });

  it("cleanup failure remains visible even if child succeeded", () => {
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: 0, signal: null, error: null }),
      rmSync: () => {
        throw new Error("EPERM cleanup");
      },
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.ok(out.messages.some((m) => /cleanup/i.test(m)));
    } finally {
      harness.dispose();
    }
  });

  it("after-snapshot throw still cleans temp and never prints OK", () => {
    let snapN = 0;
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: 0, signal: null, error: null }),
      snapshotLive: () => {
        snapN += 1;
        if (snapN === 1) {
          return {
            artifacts: [
              { name: "openagentgraph.db", size: 1, mtimeMs: 1, sha256: "a".repeat(64) },
            ],
          };
        }
        throw new Error("AFTER_SNAPSHOT_BOOM");
      },
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.equal(out.cleanupRan, true);
      assert.ok(out.messages.some((m) => /AFTER_SNAPSHOT_BOOM|after-snapshot/i.test(m)));
      assert.ok(!out.messages.some((m) => m.includes("gate-check-disposable: OK")));
      for (const d of harness.created) {
        assert.equal(fs.existsSync(d), false, "nested gate-verify dir cleaned despite snapshot throw");
      }
      assert.ok(harness.state.cleanupPaths.length >= 1);
    } finally {
      harness.dispose();
    }
  });

  it("after-snapshot throw and cleanup failure both remain visible", () => {
    let snapN = 0;
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: 0, signal: null, error: null }),
      snapshotLive: () => {
        snapN += 1;
        if (snapN === 1) {
          return {
            artifacts: [
              { name: "openagentgraph.db", size: 1, mtimeMs: 1, sha256: "b".repeat(64) },
            ],
          };
        }
        throw new Error("SNAP_FAIL");
      },
      rmSync: () => {
        throw new Error("CLEAN_FAIL");
      },
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(out.okLinePrinted, false);
      assert.ok(out.messages.some((m) => /SNAP_FAIL|after-snapshot/i.test(m)));
      assert.ok(out.messages.some((m) => /CLEAN_FAIL|cleanup/i.test(m)));
      assert.ok(out.messages.some((m) => m.startsWith("FAIL:both:")));
    } finally {
      harness.dispose();
    }
  });

  it("temp root under protected tree rejected before mkdtemp", () => {
    let mkdtempCalls = 0;
    const harness = makeLifecycleDeps({
      getTempRoot: () => path.join(liveData, "evil-temp-root"),
      mkdtempSync: () => {
        mkdtempCalls += 1;
        throw new Error("mkdtemp must not run");
      },
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 1);
      assert.equal(mkdtempCalls, 0);
      assert.equal(out.okLinePrinted, false);
      assert.equal(out.afterSnapshotRan, true);
    } finally {
      harness.dispose();
    }
  });

  it("happy path: OK printed, cleanup ran, exit 0", () => {
    const harness = makeLifecycleDeps({
      spawnGate: () => ({ status: 0, signal: null, error: null, stdout: "ok", stderr: "" }),
    });
    try {
      const out = runDisposableGateLifecycle(
        { mode: "hard", allowEmpty: true, keepTemp: false },
        harness.deps
      );
      assert.equal(out.exitCode, 0);
      assert.equal(out.okLinePrinted, true);
      assert.equal(out.afterSnapshotRan, true);
      assert.equal(out.cleanupRan, true);
      assert.ok(out.messages.some((m) => m.includes("gate-check-disposable: OK")));
      for (const d of harness.created) assert.equal(fs.existsSync(d), false);
    } finally {
      harness.dispose();
    }
  });

  it("no oag-life-root from this harness remains after dispose", () => {
    const before = new Set(
      fs
        .readdirSync(osTempRoot())
        .filter((n) => n.startsWith("oag-life-root-"))
    );
    const harness = makeLifecycleDeps({});
    try {
      runDisposableGateLifecycle({ mode: "hard", allowEmpty: true, keepTemp: false }, harness.deps);
    } finally {
      harness.dispose();
    }
    const after = fs.readdirSync(osTempRoot()).filter((n) => n.startsWith("oag-life-root-"));
    const leaked = after.filter((n) => !before.has(n));
    assert.deepEqual(leaked, [], `unexpected new life roots remain: ${leaked.join(",")}`);
    assert.equal(fs.existsSync(harness.tempRoot), false);
  });
});

describe("wrapper process integration", () => {
  it("normal invocation succeeds against disposable DB", () => {
    const r = runWrapper(["--mode", "hard", "--allow-empty"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout + r.stderr, /gate-check-disposable: OK/);
  });

  it("unknown argument fails before spawn and never prints OK", () => {
    const r = runWrapper(["--json"]);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /gate-check-disposable: OK/);
    assert.doesNotMatch(r.stdout + r.stderr, /disposable DATA_DIR=/);
  });

  it("user-supplied --data-dir fails before spawn; path stays absent", () => {
    const attacker = path.join(os.tmpdir(), `oag-attacker-datadir-${Date.now()}`);
    assert.equal(fs.existsSync(attacker), false);
    const r = runWrapper(["--data-dir", attacker]);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /gate-check-disposable: OK/);
    assert.equal(fs.existsSync(attacker), false);
  });

  it("duplicate --mode fails before spawn", () => {
    const r = runWrapper(["--mode", "hard", "--mode", "warn"]);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /gate-check-disposable: OK/);
  });

  it("missing --mode value fails before spawn", () => {
    const r = runWrapper(["--mode"]);
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout + r.stderr, /gate-check-disposable: OK/);
  });

  it("live DB fingerprint stable across wrapper (read-only fs)", () => {
    if (!fs.existsSync(liveDb)) return;
    const before = fs.statSync(liveDb);
    const r = runWrapper([]);
    assert.equal(r.status, 0, r.stderr);
    const after = fs.statSync(liveDb);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
  });
});
