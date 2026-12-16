import path from "path";
import { defineConfig } from "vitest/config";

const kernelSrc = path.resolve(__dirname, "../kernel/src").replace(/\\/g, "/");

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@openagentgraph\/kernel\/(.+)\.js$/,
        replacement: `${kernelSrc}/$1.ts`,
      },
      {
        find: "@openagentgraph/kernel",
        replacement: `${kernelSrc}/index.ts`,
      },
    ],
  },
  test: {
    // Isolate DATA_DIR to a per-worker temp dir before suite imports hit db/client.ts
    setupFiles: [path.resolve(__dirname, "src/test/vitest.setup.ts")],
    // Integration tests that set DATA_DIR themselves still work (setup runs first; they override).
    fileParallelism: true,
    // Only the node:test harness for gate-check-disposable (not Vitest).
    // Do not exclude all scripts/** so future Vitest scripts remain discoverable.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "scripts/gate-check-disposable.test.mjs",
    ],
  },
});
