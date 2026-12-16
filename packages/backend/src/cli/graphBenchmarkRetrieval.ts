import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GraphContextBudgetError } from "@openagentgraph/shared";
import { runGraphContextCli } from "./graphContext.js";

type TaskSplit = "tune" | "held-out";
export type RetrievalSplit = TaskSplit | "all";
export type RetrievalMethod = "oag" | "ripgrep";
const CATEGORIES = ["typescript", "python", "csharp", "mixed"] as const;

interface RetrievalTask {
  id: string;
  repo: string;
  category: typeof CATEGORIES[number];
  split: TaskSplit;
  parentCommit: string;
  goal: string;
  changedFiles: string[];
}

function repoRelativePath(input: string): string | undefined {
  const normalized = input.replace(/\\/g, "/").replace(/^(?:\.\/|<workspace>\/)+/, "");
  if (!normalized || /[:<>\u0000-\u001f]/.test(normalized)) return undefined;
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return undefined;
  return normalized;
}

async function loadTasks(manifest: string): Promise<RetrievalTask[]> {
  const data: { tasks?: unknown } | null = JSON.parse(await fs.readFile(manifest, "utf8"));
  if (!Array.isArray(data?.tasks) || data.tasks.length === 0) {
    throw new Error("Retrieval manifest must contain a nonempty tasks array.");
  }
  const seen = new Set<string>();
  const repoNames = new Map<string, string>();
  return data.tasks.map((task: RetrievalTask, index: number) => {
    if (!task || typeof task.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(task.id) || seen.has(task.id)
      || typeof task.repo !== "string" || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(task.repo)
      || !CATEGORIES.includes(task.category) || !["tune", "held-out"].includes(task.split)
      || typeof task.parentCommit !== "string" || !/^[a-f0-9]{40}$/.test(task.parentCommit)
      || typeof task.goal !== "string" || !task.goal.trim() || task.goal.startsWith("--")
      || !Array.isArray(task.changedFiles) || task.changedFiles.length < 1 || task.changedFiles.length > 5
      || task.changedFiles.some((file) => typeof file !== "string" || repoRelativePath(file) !== file)
      || new Set(task.changedFiles).size !== task.changedFiles.length) {
      throw new Error(`Invalid retrieval task at index ${index}.`);
    }
    const repoName = bareRepoName(task.repo);
    const other = repoNames.get(repoName);
    if (other && other !== task.repo) throw new Error(`Ambiguous bare repository name: ${repoName}.`);
    repoNames.set(repoName, task.repo);
    seen.add(task.id);
    return task;
  });
}

function bareRepoName(repo: string) {
  return `${repo.split("/")[1]!.toLowerCase()}.git`;
}

export function rankContextPaths(pack: {
  readFirstNodes: readonly { path?: string }[];
  taskVerification?: { likelyFiles: readonly string[] };
}) {
  const ranked = new Set<string>();
  for (const file of [...pack.readFirstNodes.map((node) => node.path), ...(pack.taskVerification?.likelyFiles ?? [])]) {
    const relative = file === undefined ? undefined : repoRelativePath(file);
    if (relative) ranked.add(relative);
    if (ranked.size === 10) break;
  }
  return [...ranked];
}

export function rankRipgrepPaths(workspace: string, goal: string) {
  const terms = [...new Set(goal.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])];
  if (terms.length === 0) return [];
  const result = spawnSync("rg", [
    "--no-config", "--no-ignore-global", "--no-ignore-parent", "--fixed-strings", "--word-regexp", "--ignore-case",
    "--count-matches", "--with-filename", "--null", "--color=never",
    ...terms.flatMap((term) => ["-e", term]), "--", ".",
  ], { cwd: workspace, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (result.error) throw new Error(`Could not run ripgrep (rg must be on PATH): ${result.error.message}`, { cause: result.error });
  if (result.status === 1) return [];
  if (result.status !== 0) throw new Error(`ripgrep failed (${result.signal ?? result.status}): ${result.stderr.trim()}`);

  // NUL separates the filename from the count, including on Windows.
  const matches: { path: string; count: number }[] = [];
  let parsedLength = 0;
  for (const [record, file, count] of result.stdout.matchAll(/([^\0]+)\0([1-9][0-9]*)\r?\n/g)) {
    parsedLength += record.length;
    const relative = repoRelativePath(file!);
    if (relative) matches.push({ path: relative, count: Number(count) });
  }
  if (parsedLength !== result.stdout.length) throw new Error("Unexpected ripgrep count output.");
  return matches.sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, 10).map((match) => match.path);
}

export function scoreRetrievalPaths(topPaths: string[], changedFiles: string[]) {
  const top5 = topPaths.slice(0, 5);
  const top10 = topPaths.slice(0, 10);
  const matchedAt5 = changedFiles.filter((file) => top5.includes(file)).length;
  const matchedAt10 = changedFiles.filter((file) => top10.includes(file)).length;
  return {
    changedFileCount: changedFiles.length,
    matchedAt5,
    matchedAt10,
    recallAt5: matchedAt5 / changedFiles.length,
    recallAt10: matchedAt10 / changedFiles.length,
  };
}

function git(args: string[], noHooks: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
  return execFileSync("git", ["-c", `core.hooksPath=${noHooks}`, "-c", "core.autocrlf=false", ...args], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...env,
      GIT_ALLOW_PROTOCOL: "file",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
  }).trim();
}

async function withTaskCheckout<T>(repos: string, task: RetrievalTask, run: (workspace: string) => Promise<T>) {
  const source = path.resolve(repos, bareRepoName(task.repo));
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "oag-retrieval-"));
  const workspace = path.join(temp, "checkout");
  const noHooks = path.join(temp, "no-hooks");
  try {
    if (git([`--git-dir=${source}`, "rev-parse", "--is-bare-repository"], noHooks) !== "true") {
      throw new Error(`Expected a local bare repository: ${bareRepoName(task.repo)}.`);
    }
    git(["clone", "--shared", "--template=", "--no-checkout", "--no-tags", "--", source, workspace], noHooks);
    git(["-C", workspace, "checkout", "--detach", task.parentCommit], noHooks);
    if (git(["-C", workspace, "rev-parse", "HEAD"], noHooks) !== task.parentCommit) throw new Error("Wrong checkout commit.");
    return await run(workspace);
  } finally {
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

interface RetrievalResult extends ReturnType<typeof scoreRetrievalPaths> {
  id: string;
  category: RetrievalTask["category"];
  split: TaskSplit;
  status: "scored" | "budget_refused";
  topPaths: string[];
}

function summarize(results: RetrievalResult[]) {
  return {
    tasks: results.length,
    budgetRefusals: results.filter((row) => row.status === "budget_refused").length,
    recallAt5: results.reduce((sum, row) => sum + row.recallAt5, 0) / results.length,
    recallAt10: results.reduce((sum, row) => sum + row.recallAt10, 0) / results.length,
  };
}

export async function runGraphBenchmarkRetrieval(input: {
  manifest: string;
  repos: string;
  split: RetrievalSplit;
  method?: RetrievalMethod;
}) {
  const method = input.method ?? "oag";
  const tasks = (await loadTasks(input.manifest)).filter((task) => input.split === "all" || task.split === input.split);
  if (tasks.length === 0) throw new Error(`No tasks for split ${input.split}.`);
  const results: RetrievalResult[] = [];
  for (const task of tasks) {
    try {
      results.push(await withTaskCheckout(input.repos, task, async (workspace) => {
        const scored = (topPaths: string[], status: RetrievalResult["status"] = "scored"): RetrievalResult => ({
          id: task.id, category: task.category, split: task.split, status, topPaths,
          ...scoreRetrievalPaths(topPaths, task.changedFiles),
        });
        if (method === "ripgrep") return scored(rankRipgrepPaths(workspace, task.goal));
        try {
          const pack = await runGraphContextCli(["--workspace", workspace, "--goal", task.goal, "--redact-root", "--json"], () => {});
          return scored(rankContextPaths(pack));
        } catch (error) {
          if (!(error instanceof GraphContextBudgetError)) throw error;
          return scored([], "budget_refused");
        }
      }));
    } catch (error) {
      throw new Error(`Retrieval task ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const cohorts = (["tune", "held-out"] as const).flatMap((split) => {
    const cohort = results.filter((row) => row.split === split);
    if (!cohort.length) return [];
    return [{
      split,
      overall: summarize(cohort),
      byCategory: Object.fromEntries(CATEGORIES.flatMap((category) => {
        const rows = cohort.filter((row) => row.category === category);
        return rows.length ? [[category, summarize(rows)]] : [];
      })),
    }];
  });
  return { method, metric: "macro_recall" as const, results, cohorts };
}
