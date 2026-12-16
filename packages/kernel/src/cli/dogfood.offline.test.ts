import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDogfoodCli } from "./dogfood.js";

vi.setConfig({ testTimeout: 60_000 });

const tempRoots: string[] = [];

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oag-offline-dogfood-"));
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

describe("offline static dogfood", () => {
  it("default export writes artifacts and reports offline capability fields", async () => {
    const workspace = makeWorkspace();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const payload = await runDogfoodCli(["--workspace", workspace, "--json"]);
    logSpy.mockRestore();

    expect(payload.mode).toBe("offline_static");
    expect(payload.productGraphApplied).toBe(false);
    expect(payload.databaseUsed).toBe(false);
    expect(payload.artifactWritten).toBe(true);
    expect(payload.outputPath).toBe(path.join(workspace, "GRAPH_REPORT.md"));
    expect(fs.existsSync(path.join(workspace, "GRAPH_REPORT.md"))).toBe(true);
    expect(fs.existsSync(path.join(workspace, ".oag", "graph.json"))).toBe(true);
    expect(fs.existsSync(path.join(workspace, ".tmp-dogfood-data"))).toBe(false);
    expect(payload.writtenPaths?.length).toBeGreaterThan(0);
    expect(payload.notes?.some((n) => /Product Graph/i.test(n))).toBe(true);
  });

  it("--no-export does not write handoff and does not claim to", async () => {
    const workspace = makeWorkspace();
    const jsonSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const payload = await runDogfoodCli(["--workspace", workspace, "--no-export", "--json"]);
    jsonSpy.mockRestore();

    expect(payload.mode).toBe("offline_static");
    expect(payload.productGraphApplied).toBe(false);
    expect(payload.databaseUsed).toBe(false);
    expect(payload.artifactWritten).toBe(false);
    expect(payload.outputPath).toBeUndefined();
    expect(payload.writtenPaths).toEqual([]);
    expect(fs.existsSync(path.join(workspace, "GRAPH_REPORT.md"))).toBe(false);
    expect(fs.existsSync(path.join(workspace, ".tmp-dogfood-data"))).toBe(false);
    expect(payload.scan.fileCount).toBeGreaterThan(0);

    const humanSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await runDogfoodCli(["--workspace", workspace, "--no-export"]);
    const human = humanSpy.mock.calls.map((c) => String(c[0])).join("\n");
    humanSpy.mockRestore();
    expect(human).toMatch(/scan-only|none written/i);
    expect(human).not.toMatch(/^Wrote /m);
    expect(human).toMatch(/Product Graph persistence: NOT performed/i);
  });
});
