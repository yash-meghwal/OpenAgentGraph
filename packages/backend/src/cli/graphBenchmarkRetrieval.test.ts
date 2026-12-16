import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GraphContextBudgetError } from "@openagentgraph/shared";
import { runGraphContextCli } from "./graphContext.js";
import { runGraphBenchmarkExternalCli } from "./graphBenchmarkExternal.js";
import { rankContextPaths, rankRipgrepPaths, scoreRetrievalPaths } from "./graphBenchmarkRetrieval.js";

vi.mock("./graphContext.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./graphContext.js")>();
  return { ...actual, runGraphContextCli: vi.fn(actual.runGraphContextCli) };
});

const owned: string[] = [];
const hasRipgrep = spawnSync("rg", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(runGraphContextCli).mockClear();
  await Promise.all(owned.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const GOAL = "fix invoice calculation in src/invoice.ts";
function git(cwd: string, ...argv: string[]) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=OAG Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", `core.hooksPath=${path.join(cwd, "no-hooks")}`, ...argv], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, windowsHide: true,
  }).trim();
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "oag-retrieval-test-"));
  owned.push(root);
  const source = path.join(root, "source");
  await fs.mkdir(path.join(source, "src"), { recursive: true });
  await fs.writeFile(path.join(source, "package.json"), '{"name":"oag-eval-test","type":"module"}\n');
  const invoice = path.join(source, "src", "invoice.ts");
  await fs.writeFile(invoice, "export const invoiceTotal = () => 0;\n");
  await fs.writeFile(path.join(source, "src", "ledger.ts"), "export const ledgerTotal = () => 1;\n");
  git(source, "init", "--template=");
  git(source, "add", ".");
  git(source, "commit", "-m", "parent");
  const parent = git(source, "rev-parse", "HEAD");
  await fs.writeFile(invoice, "export const invoiceTotal = () => 42;\n");
  await fs.writeFile(path.join(source, "src", "future.ts"), "export const later = true; // invoiceTotal invoiceTotal\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "fix");
  const head = git(source, "rev-parse", "HEAD");
  const bare = path.join(root, "invoice.git");
  git(root, "clone", "--bare", "--template=", "--", source, bare);
  const manifest = path.join(root, "tasks.json");
  const task = {
    id: "invoice-tune", repo: "demo/invoice", category: "typescript", split: "tune",
    parentCommit: parent, goal: GOAL, changedFiles: ["src/invoice.ts"],
  };
  await fs.writeFile(manifest, JSON.stringify({ tasks: [
    task,
    { ...task, id: "invoice-held", split: "held-out", goal: "find ledger total", changedFiles: ["src/ledger.ts"] },
  ] }));
  return { root, manifest, bare, parent, head, task, argv: ["--tasks", manifest, "--repos", root, "--json"] };
}

describe("external task retrieval", () => {
  it("deduplicates normalized read-first and likely files before applying cutoffs", () => {
    const paths = rankContextPaths({
      readFirstNodes: [{}, { path: "./src/a.ts" }, { path: "src\\a.ts" }, { path: "<workspace>/src/b.ts" },
        { path: "C:/outside.ts" }, { path: "../src/escape.ts" }, { path: "/outside.ts" }],
      taskVerification: { likelyFiles: ["src/b.ts", ..."cdefghijk".split("").map((x) => `src/${x}.ts`)] },
    });
    expect(paths).toEqual("abcdefghij".split("").map((x) => `src/${x}.ts`));
    expect(scoreRetrievalPaths(paths, ["src/e.ts", "src/f.ts", "src/j.ts", "src/k.ts"])).toEqual({
      changedFileCount: 4, matchedAt5: 1, matchedAt10: 3, recallAt5: 0.25, recallAt10: 0.75,
    });
  });

  it("uses the real context CLI on the pinned parent and emits only the tuning result by default", async () => {
    const f = await fixture();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const output = path.join(f.root, "result.json");
    const payload = await runGraphBenchmarkExternalCli([...f.argv, "--output", output]);
    expect(payload).toMatchObject({
      method: "oag",
      metric: "macro_recall",
      results: [{ id: f.task.id, status: "scored", matchedAt5: 1, matchedAt10: 1 }],
      cohorts: [{ split: "tune", overall: { tasks: 1, recallAt5: 1, recallAt10: 1 } }],
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual(payload);
    expect(JSON.parse(await fs.readFile(output, "utf8"))).toEqual(payload);
    const [argv] = vi.mocked(runGraphContextCli).mock.calls[0]!;
    const workspace = argv[1]!;
    expect(argv).toEqual(["--workspace", workspace, "--goal", GOAL, "--redact-root", "--json"]);
    expect(JSON.stringify(payload)).not.toContain("future.ts");
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect(git(f.root, `--git-dir=${f.bare}`, "rev-parse", "HEAD")).toBe(f.head);
  }, 30_000);

  it.skipIf(!hasRipgrep)("ranks literal whole-word occurrences with stable ties and normal ignore rules", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "oag-ripgrep-test-"));
    owned.push(root);
    git(root, "init", "--template=");
    await Promise.all(Object.entries({
      "a space.md": "needle needle\nneedlework\n",
      "b.ts": "Needle\nType_Name\n",
      "c.ts": "needle NEEDLE type_name\n",
      "not-a-match.ts": "needlework x_type_name\n",
      ".hidden.ts": "needle needle needle needle\n",
      "ignored.ts": "needle needle needle needle\n",
      ".gitignore": "ignored.ts\n",
      ".ripgreprc": "--invalid-for-this-test\n",
      ...Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`z${index}.ts`, "needle\n"])),
    }).map(([name, contents]) => fs.writeFile(path.join(root, name), contents)));
    vi.stubEnv("RIPGREP_CONFIG_PATH", path.join(root, ".ripgreprc"));
    expect(rankRipgrepPaths(root, "Needle NEEDLE, Type_Name.")).toEqual([
      "c.ts", "a space.md", "b.ts", "z0.ts", "z1.ts", "z2.ts", "z3.ts", "z4.ts", "z5.ts", "z6.ts",
    ]);
    expect(rankRipgrepPaths(root, "unmatched")).toEqual([]);
    expect(rankRipgrepPaths(root, "...")).toEqual([]);
    expect(() => rankRipgrepPaths(path.join(root, "missing"), "needle")).toThrow(/Could not run ripgrep/);
  });

  it.skipIf(!hasRipgrep)("scores ripgrep on the same pinned parent and never calls graph context", async () => {
    const f = await fixture();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await fs.writeFile(f.manifest, JSON.stringify({ tasks: [{ ...f.task, goal: "invoiceTotal" }] }));
    const payload = await runGraphBenchmarkExternalCli([...f.argv, "--method", "ripgrep"]);
    expect(payload).toMatchObject({
      method: "ripgrep", metric: "macro_recall",
      results: [{ id: f.task.id, status: "scored", topPaths: ["src/invoice.ts"], matchedAt5: 1, matchedAt10: 1 }],
      cohorts: [{ split: "tune", overall: { tasks: 1, budgetRefusals: 0, recallAt5: 1, recallAt10: 1 } }],
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runGraphContextCli)).not.toHaveBeenCalled();
    expect(git(f.root, `--git-dir=${f.bare}`, "rev-parse", "HEAD")).toBe(f.head);
  }, 30_000);

  it("counts budget refusals as zero, keeps splits separate and does not silently score other errors", async () => {
    const f = await fixture();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(runGraphContextCli).mockImplementationOnce(async ([, workspace]) => {
      expect(git(workspace!, "rev-parse", "HEAD")).toBe(f.parent);
      expect(await fs.readFile(path.join(workspace!, "src", "invoice.ts"), "utf8")).toContain("=> 0;");
      await expect(fs.stat(path.join(workspace!, "src", "future.ts"))).rejects.toMatchObject({ code: "ENOENT" });
      throw new GraphContextBudgetError(12_000, 12_001, "pretty JSON");
    });
    const payload = await runGraphBenchmarkExternalCli([...f.argv, "--split", "all"]);
    expect(payload).toMatchObject({
      results: [{ id: f.task.id, status: "budget_refused", recallAt5: 0, recallAt10: 0, topPaths: [] },
        { id: "invoice-held", status: "scored" }],
      cohorts: [{ split: "tune", overall: { budgetRefusals: 1, recallAt10: 0 } },
        { split: "held-out", overall: { tasks: 1, budgetRefusals: 0 } }],
    });
    log.mockClear();
    vi.mocked(runGraphContextCli).mockRejectedValueOnce(new Error("scan failed"));
    await expect(runGraphBenchmarkExternalCli([...f.argv, "--split", "held-out"]))
      .rejects.toThrow("Retrieval task invoice-held failed: scan failed");
    expect(log).not.toHaveBeenCalled();
  }, 30_000);

  it("rejects invalid task-mode arguments before checkout", async () => {
    await expect(runGraphBenchmarkExternalCli(["--tasks", "tasks.json"])).rejects.toThrow("--tasks requires --repos");
    await expect(runGraphBenchmarkExternalCli(["--tasks", "tasks.json", "--repos", "repos", "--catalog"]))
      .rejects.toThrow("--tasks cannot be combined");
    await expect(runGraphBenchmarkExternalCli(["--tasks", "tasks.json", "--repos", "repos", "--split", "test"]))
      .rejects.toThrow("--split must be");
    await expect(runGraphBenchmarkExternalCli(["--tasks", "tasks.json", "--repos", "repos", "--method", "other"]))
      .rejects.toThrow("--method must be");
    await expect(runGraphBenchmarkExternalCli(["--catalog", "--method", "ripgrep"]))
      .rejects.toThrow("--method require --tasks");
  });
});
