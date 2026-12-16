import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GRAPH_CHECK_PRODUCT_GRAPH_CAPABILITY_ERROR,
  runGraphCheckCli,
} from "./graphCheck.js";

vi.setConfig({ testTimeout: 60_000 });

const tempRoots: string[] = [];

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oag-graph-check-"));
  tempRoots.push(root);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "tmp", private: true }));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "index.ts"), "export const ok = true;\n");
  return root;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("graph:check Product Graph capability", () => {
  it("rejects --product-graph-id early without a backend loader", async () => {
    const workspace = makeWorkspace();
    await expect(
      runGraphCheckCli([
        "--workspace",
        workspace,
        "--product-graph-id",
        "default",
        "--json",
      ])
    ).rejects.toThrow(GRAPH_CHECK_PRODUCT_GRAPH_CAPABILITY_ERROR);
    // No scan artifacts from failed early exit
    expect(fs.existsSync(path.join(workspace, ".oag"))).toBe(false);
  });

  it("accepts --product-graph-id when a loader is supplied", async () => {
    const workspace = makeWorkspace();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const loader = vi.fn(async () => undefined);
    const result = await runGraphCheckCli(
      ["--workspace", workspace, "--product-graph-id", "default", "--mode", "warn", "--json"],
      { loadProductGraphProjection: loader }
    );
    logSpy.mockRestore();
    expect(loader).toHaveBeenCalledWith("default", expect.any(Object));
    expect(result).toBeDefined();
    expect(result.agentHarnessReport).toBeDefined();
  });
});
