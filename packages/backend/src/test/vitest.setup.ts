/**
 * Backend Vitest setup — isolate DATA_DIR before any test file imports db/client.
 * Each worker process gets its own temp directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const workerId = process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? String(process.pid);
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `oag-vitest-data-${workerId}-`));

// Must be set before any suite imports client.ts / config that reads DATA_DIR.
process.env.DATA_DIR = tempDataDir;
process.env.NODE_ENV = process.env.NODE_ENV ?? "test";

afterAll(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

export {};
