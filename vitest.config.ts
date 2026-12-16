import path from "path";
import { defineConfig } from "vitest/config";

/**
 * Resolve @openagentgraph/kernel to TypeScript sources during tests so vi.mock
 * of node builtins (child_process, fs/promises) applies to scanner code that
 * now lives in the kernel package (Slice 2A).
 */
const kernelSrc = path.resolve(__dirname, "packages/kernel/src").replace(/\\/g, "/");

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
    // Workspace packages use their own npm test scripts; this config is used
    // when vitest is invoked from the monorepo root.
    // Isolate backend DATA_DIR before db/client imports (Slice 6C1 isolation).
    setupFiles: [path.resolve(__dirname, "packages/backend/src/test/vitest.setup.ts")],
  },
});
