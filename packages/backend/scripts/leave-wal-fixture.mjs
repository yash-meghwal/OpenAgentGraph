/**
 * Disposable helper: leave a committed non-empty WAL after writer hard-kill.
 *
 * Usage:
 *   node leave-wal-fixture.mjs <dbPath>
 *   node leave-wal-fixture.mjs <dbPath> --mode=ready   (default)
 *   node leave-wal-fixture.mjs <dbPath> --mode=never-ready
 *   node leave-wal-fixture.mjs <dbPath> --mode=malformed-ready
 *
 * Test-only modes are not production exports. Temp paths only.
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const dbPath = process.argv[2];
const modeArg = process.argv.find((a) => a.startsWith("--mode="));
const mode = modeArg ? modeArg.slice("--mode=".length) : "ready";

if (!dbPath || dbPath === "undefined" || dbPath === "null" || !String(dbPath).trim()) {
  console.error("leave-wal-fixture: db path required");
  process.exit(2);
}

const resolved = path.resolve(dbPath);
if (/[\\/]packages[\\/]backend[\\/]data([\\/]|$)/i.test(resolved)) {
  console.error("leave-wal-fixture: refusing path under packages/backend/data");
  process.exit(2);
}

if (mode === "never-ready") {
  // Hold forever without READY — parent must reap on timeout/failure.
  setInterval(() => {}, 1 << 30);
  // never prints READY
} else if (mode === "malformed-ready") {
  process.stdout.write("NOT-READY-TOKEN\n");
  setInterval(() => {}, 1 << 30);
} else {
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const db = new Database(resolved);
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.pragma("synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS gate_wal_marker (
      id TEXT PRIMARY KEY NOT NULL,
      payload TEXT NOT NULL
    );
    DELETE FROM gate_wal_marker;
    INSERT INTO gate_wal_marker (id, payload) VALUES ('marker', 'committed-before-kill');
  `);
  for (let i = 0; i < 40; i += 1) {
    db.prepare("INSERT INTO gate_wal_marker (id, payload) VALUES (?, ?)").run(
      `row-${i}`,
      "x".repeat(2048)
    );
  }

  process.stdout.write("READY\n");
  setInterval(() => {}, 1 << 30);
}
