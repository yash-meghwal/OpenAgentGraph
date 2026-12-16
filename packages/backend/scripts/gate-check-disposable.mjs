#!/usr/bin/env node
/**
 * Verification-only: run Product Graph gate against a fresh disposable DATA_DIR.
 *
 * The live repository DB was never opened through SQLite and was never restored,
 * migrated, checkpointed, or written; read-only filesystem handles are used for
 * metadata and SHA-256 snapshots of packages/backend/data/openagentgraph.db*.
 *
 * Accepted CLI only:
 *   node packages/backend/scripts/gate-check-disposable.mjs [--mode hard|warn] [--allow-empty] [--keep-temp] [--help]
 *
 * After temp resources exist, this wrapper never calls process.exit(); it sets
 * process.exitCode only after cleanup and after-snapshot complete.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GATE_CHILD_TIMEOUT_MS,
  parseWrapperArgs,
  runDisposableGateLifecycle,
} from "./gate-check-disposable.lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const FIXED_GATE_JS = path.join(REPO_ROOT, "packages", "backend", "dist", "cli", "gate.js");
const LIVE_DATA = path.join(REPO_ROOT, "packages", "backend", "data");

function printUsage() {
  console.log(
    "Usage: node packages/backend/scripts/gate-check-disposable.mjs [--mode hard|warn] [--allow-empty] [--keep-temp]"
  );
  console.log(
    "Disposable DATA_DIR is created automatically. --data-dir and other overrides are rejected."
  );
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function snapshotRepoData() {
  const artifacts = [];
  if (!fs.existsSync(LIVE_DATA)) {
    return { dataDir: LIVE_DATA, artifacts };
  }
  for (const name of fs.readdirSync(LIVE_DATA)) {
    if (!/^openagentgraph\.db(-wal|-shm)?$/i.test(name)) continue;
    const full = path.join(LIVE_DATA, name);
    const st = fs.statSync(full);
    if (!st.isFile()) continue;
    artifacts.push({
      name,
      path: full,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: sha256File(full),
    });
  }
  artifacts.sort((a, b) => a.name.localeCompare(b.name));
  return { dataDir: LIVE_DATA, artifacts };
}

function snapshotsEqual(a, b) {
  if (a.artifacts.length !== b.artifacts.length) return false;
  for (let i = 0; i < a.artifacts.length; i += 1) {
    const x = a.artifacts[i];
    const y = b.artifacts[i];
    if (x.name !== y.name) return false;
    if (x.size !== y.size) return false;
    if (x.mtimeMs !== y.mtimeMs) return false;
    if (x.sha256 !== y.sha256) return false;
  }
  return true;
}

function formatSnap(snap) {
  if (snap.artifacts.length === 0) {
    return "(no openagentgraph.db* under packages/backend/data)";
  }
  return snap.artifacts
    .map((a) => `${a.name}|size=${a.size}|mtimeMs=${a.mtimeMs}|sha256=${a.sha256}`)
    .join("\n");
}

function main() {
  const parsed = parseWrapperArgs(process.argv.slice(2));
  // Pre-lifecycle only: no temp resources — process.exit is safe.
  if (!parsed.ok) {
    console.error(`gate-check-disposable: ${parsed.error}`);
    process.exit(1);
  }
  const options = parsed.options;
  if (options.help) {
    printUsage();
    process.exit(0);
  }

  if (!fs.existsSync(path.join(REPO_ROOT, "package.json"))) {
    console.error(`gate-check-disposable: repo root does not look valid: ${REPO_ROOT}`);
    process.exit(1);
  }
  if (!fs.existsSync(FIXED_GATE_JS)) {
    console.error(
      `gate-check-disposable: gate.js missing: ${FIXED_GATE_JS} (build packages/backend first)`
    );
    process.exit(1);
  }

  const outcome = runDisposableGateLifecycle(options, {
    getTempRoot: () => os.tmpdir(),
    mkdtempSync: (prefix) => fs.mkdtempSync(prefix),
    mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
    rmSync: (p, opts) => fs.rmSync(p, opts),
    realpathSync: (p) => fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p),
    snapshotLive: () => snapshotRepoData(),
    snapshotsEqual,
    formatSnap,
    spawnGate: (gateArgs, childEnv) =>
      spawnSync(process.execPath, gateArgs, {
        cwd: REPO_ROOT,
        env: childEnv,
        encoding: "utf8",
        timeout: DEFAULT_GATE_CHILD_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        killSignal: "SIGKILL",
      }),
    log: (line) => {
      if (line.startsWith("BEFORE_SNAP:")) {
        console.log(`gate-check-disposable: repository snapshot BEFORE:\n${line.slice("BEFORE_SNAP:".length)}`);
        return;
      }
      if (line.startsWith("AFTER_SNAP:")) {
        console.log(`gate-check-disposable: repository snapshot AFTER:\n${line.slice("AFTER_SNAP:".length)}`);
        return;
      }
      if (line.startsWith("DISPOSABLE:")) {
        console.log(`gate-check-disposable: disposable DATA_DIR=${line.slice("DISPOSABLE:".length)}`);
        return;
      }
      if (line.startsWith("CHILD_OUT:")) {
        process.stdout.write(line.slice("CHILD_OUT:".length));
        return;
      }
      if (line.startsWith("CHILD_ERR:")) {
        process.stderr.write(line.slice("CHILD_ERR:".length));
        return;
      }
      if (line.startsWith("ERROR:") || line.startsWith("FAIL:")) {
        console.error(`gate-check-disposable: ${line.slice(line.indexOf(":") + 1)}`);
        return;
      }
      if (line.startsWith("CLEANUP:")) {
        if (line.startsWith("CLEANUP:kept:")) {
          console.log(`gate-check-disposable: kept temp at ${line.slice("CLEANUP:kept:".length)}`);
        }
        return;
      }
      if (line.startsWith("gate-check-disposable: OK")) {
        console.log(line);
        return;
      }
    },
    env: process.env,
    gateJs: FIXED_GATE_JS,
    repoRoot: REPO_ROOT,
    liveData: LIVE_DATA,
  });

  process.exitCode = outcome.exitCode;
}

main();
