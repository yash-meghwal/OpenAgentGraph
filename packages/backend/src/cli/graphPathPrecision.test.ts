import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateGraphPathBenchmark, GRAPH_PATH_BENCHMARKS } from "@openagentgraph/shared";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";

vi.setConfig({ testTimeout: 60_000 });

const tempRoots: string[] = [];

function fixtureRoot(...segments: string[]) {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..", "tests", "fixtures", "graph", ...segments);
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("graph path precision fixtures", () => {
  it("avoids doc_section detours for MainViewModel -> MpvPlayerAdapter", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "oag-path-precision-"));
    tempRoots.push(workspace);
    fs.cpSync(fixtureRoot("fixture-csharp-media-player"), workspace, { recursive: true });
    const scan = await runKernelWorkspaceScan(workspace);
    const benchmark = GRAPH_PATH_BENCHMARKS.find(
      (entry) => entry.fixture === "fixture-csharp-media-player" && entry.to === "MpvPlayerAdapter"
    );
    expect(benchmark).toBeDefined();
    const evaluated = evaluateGraphPathBenchmark(scan.unifiedGraph, benchmark!);
    expect(evaluated.passed).toBe(true);
    expect(evaluated.pathLabels.join(" ")).toMatch(/MpvPlayerAdapter/i);
    expect(evaluated.pathLabels.some((label) => /doc_section/i.test(label))).toBe(false);
  });
});