import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

const kernelRun = vi.fn(async (
  _argv: string[],
  options?: {
    loadProductGraphProjection?: (id: string, opts: { dataDir?: string }) => Promise<unknown>;
  }
) => {
  expect(options?.loadProductGraphProjection).toBeTypeOf("function");
  // Exercise the backend loader path without relying on a live singleton SQLite handle
  // left closed by other tests.
  await options!.loadProductGraphProjection!("default", { dataDir: "/tmp/unused" });
  // Honest combined contract sample (fusion pass + harness fail).
  return {
    ok: false,
    status: "graph_check_needs_attention",
    fusionOk: true,
    harnessOk: false,
    failingComponents: ["harness"],
    reasonCodes: ["harness_not_ready"],
    agentHarnessReport: { ok: false },
  };
});

vi.mock("@openagentgraph/kernel/cli/graphCheck.js", () => ({
  runGraphCheckCli: kernelRun,
}));

vi.mock("../db/client.js", () => ({
  initDb: vi.fn(),
  closeDb: vi.fn(),
}));

vi.mock("../db/productGraphRepo.js", () => ({
  getProductGraphProjection: vi.fn(async (id: string) => ({
    schemaVersion: "1",
    productGraphId: id,
    nodes: [],
    edges: [],
    events: [],
    summary: {
      nodeCount: 0,
      edgeCount: 0,
      nodesByKind: {},
      edgesByKind: {},
      unresolvedOpenQuestionCount: 0,
      blockedTaskCount: 0,
    },
  })),
}));

afterEach(() => {
  vi.clearAllMocks();
});

describe("backend graph:check Product Graph adapter", () => {
  it("injects a Product Graph loader into the kernel offline check", async () => {
    const { runGraphCheckCli } = await import("./graphCheck.js");
    const { getProductGraphProjection } = await import("../db/productGraphRepo.js");
    const { initDb, closeDb } = await import("../db/client.js");

    const result = await runGraphCheckCli([
      "--workspace",
      "/tmp/ws",
      "--product-graph-id",
      "default",
      "--json",
    ]);

    expect(kernelRun).toHaveBeenCalled();
    expect(initDb).toHaveBeenCalled();
    expect(getProductGraphProjection).toHaveBeenCalledWith("default");
    expect(closeDb).toHaveBeenCalled();
    expect(result.agentHarnessReport).toBeDefined();
  });
});
