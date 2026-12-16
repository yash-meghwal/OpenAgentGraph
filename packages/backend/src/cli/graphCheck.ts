/** Backend adapter — product-graph SQLite path; offline impl in @openagentgraph/kernel. */
import {
  runGraphCheckCli as runKernelGraphCheckCli,
  type GraphCheckRuntimeOptions,
} from "@openagentgraph/kernel/cli/graphCheck.js";

async function loadProductGraphProjection(productGraphId: string) {
  const [{ closeDb, initDb }, { getProductGraphProjection }] = await Promise.all([
    import("../db/client.js"),
    import("../db/productGraphRepo.js"),
  ]);
  initDb();
  try {
    return await getProductGraphProjection(productGraphId);
  } finally {
    closeDb();
  }
}

export async function runGraphCheckCli(argv = process.argv.slice(2)) {
  return runKernelGraphCheckCli(argv, {
    loadProductGraphProjection: async (productGraphId) => loadProductGraphProjection(productGraphId),
  } satisfies GraphCheckRuntimeOptions);
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (!process.env.VITEST && /\/(?:src|dist)\/cli\/graphCheck\.(?:ts|js)$/.test(invokedPath)) {
  runGraphCheckCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
