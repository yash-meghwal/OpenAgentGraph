import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listHarnessGitignoreMissingPatterns,
  listHarnessTrackedGeneratedPaths,
} from "./graphHarnessMetadata.js";

const tempPaths: string[] = [];

afterEach(() => {
  for (const dir of tempPaths.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolatedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_AUTHOR_NAME: "Harness Test",
    GIT_AUTHOR_EMAIL: "harness-test@example.com",
    GIT_COMMITTER_NAME: "Harness Test",
    GIT_COMMITTER_EMAIL: "harness-test@example.com",
  };
}

function runGit(cwd: string, args: string[]) {
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=", "-c", "init.defaultBranch=main", ...args],
    { cwd, stdio: "pipe", env: isolatedGitEnv() }
  );
}

function createTempGitWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oag-harness-git-"));
  tempPaths.push(root);
  runGit(root, ["init", "--quiet"]);
  return root;
}

function commitTracked(root: string, message: string, paths: string[], forcePaths: string[] = []) {
  if (paths.length) runGit(root, ["add", "--", ...paths]);
  if (forcePaths.length) runGit(root, ["add", "-f", "--", ...forcePaths]);
  runGit(root, ["commit", "--quiet", "--no-verify", "-m", message]);
}

describe("graphHarnessMetadata tracked generated paths", () => {
  it("ignores gitignored untracked generated artifacts on disk", () => {
    const root = createTempGitWorkspace();
    fs.writeFileSync(path.join(root, ".gitignore"), [
      "dist/",
      ".oag/",
      "OpenAgentGraphPro/",
    ].join("\n"));
    fs.writeFileSync(path.join(root, "README.md"), "# harness test\n");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.mkdirSync(path.join(root, ".oag"), { recursive: true });
    fs.mkdirSync(path.join(root, "OpenAgentGraphPro"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist", "bundle.js"), "console.log('ignored');\n");
    fs.writeFileSync(path.join(root, ".oag", "graph.json"), "{}\n");
    fs.writeFileSync(path.join(root, "OpenAgentGraphPro", "scratch.txt"), "ignored\n");

    commitTracked(root, "initial", [".gitignore", "README.md"]);

    const tracked = listHarnessTrackedGeneratedPaths(root);
    expect(tracked).not.toContain("dist/bundle.js");
    expect(tracked).not.toContain(".oag/graph.json");
    expect(tracked).not.toContain("OpenAgentGraphPro/scratch.txt");
    expect(listHarnessGitignoreMissingPatterns(root)).not.toContain("dist/");
    expect(listHarnessGitignoreMissingPatterns(root)).not.toContain(".oag/");
  });

  it("reports force-tracked generated artifacts from git ls-files", () => {
    const root = createTempGitWorkspace();
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    fs.writeFileSync(path.join(root, "README.md"), "# harness test\n");
    fs.writeFileSync(path.join(root, "GRAPH_REPORT.md"), "# tracked report\n");

    commitTracked(root, "track report", [".gitignore", "README.md"], ["GRAPH_REPORT.md"]);

    const tracked = listHarnessTrackedGeneratedPaths(root);
    expect(tracked).toContain("GRAPH_REPORT.md");
  });

  it("does not treat unrelated gitignore lines as covering dist/", () => {
    const root = createTempGitWorkspace();
    fs.writeFileSync(path.join(root, ".gitignore"), "webview-dist/\n");
    fs.writeFileSync(path.join(root, "README.md"), "# harness test\n");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist", "bundle.js"), "console.log('tracked');\n");

    commitTracked(root, "track dist output", [".gitignore", "README.md"], ["dist/bundle.js"]);

    expect(listHarnessGitignoreMissingPatterns(root)).toContain("dist/");
  });

  it("scopes git ls-files to package workspace roots inside a parent repo", () => {
    const root = createTempGitWorkspace();
    const packageRoot = path.join(root, "packages", "backend");
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    fs.writeFileSync(path.join(root, "README.md"), "# mono\n");
    fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "backend" }, null, 2));
    fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(packageRoot, "dist", "app.js"), "console.log('ignored');\n");

    commitTracked(root, "initial", [".gitignore", "README.md", "packages/backend/package.json"]);

    const tracked = listHarnessTrackedGeneratedPaths(packageRoot);
    expect(tracked).not.toContain("dist/app.js");
    expect(listHarnessGitignoreMissingPatterns(packageRoot)).not.toContain("dist/");
  });

  it("reports force-tracked GRAPH_REPORT.md relative to package workspace roots", () => {
    const root = createTempGitWorkspace();
    const packageRoot = path.join(root, "packages", "backend");
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    fs.writeFileSync(path.join(root, "README.md"), "# mono\n");
    fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "backend" }, null, 2));
    fs.writeFileSync(path.join(packageRoot, "GRAPH_REPORT.md"), "# pkg report\n");

    commitTracked(
      root,
      "track pkg report",
      [".gitignore", "README.md", "packages/backend/package.json"],
      ["packages/backend/GRAPH_REPORT.md"]
    );

    expect(listHarnessTrackedGeneratedPaths(packageRoot)).toContain("GRAPH_REPORT.md");
  });

  it("reports force-tracked dist/tracked.js relative to package workspace roots", () => {
    const root = createTempGitWorkspace();
    const packageRoot = path.join(root, "packages", "backend");
    fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    fs.writeFileSync(path.join(root, "README.md"), "# mono\n");
    fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "backend" }, null, 2));
    fs.writeFileSync(path.join(packageRoot, "dist", "tracked.js"), "module.exports = {};\n");

    commitTracked(
      root,
      "track dist",
      [".gitignore", "README.md", "packages/backend/package.json"],
      ["packages/backend/dist/tracked.js"]
    );

    expect(listHarnessTrackedGeneratedPaths(packageRoot)).toContain("dist/tracked.js");
    expect(listHarnessTrackedGeneratedPaths(packageRoot)).not.toContain(
      "packages/backend/dist/tracked.js"
    );
  });

  it("detects git worktrees where .git is a pointer file", () => {
    const root = createTempGitWorkspace();
    fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
    fs.writeFileSync(path.join(root, "README.md"), "# main\n");
    commitTracked(root, "initial", [".gitignore", "README.md"]);

    const worktreePath = path.join(path.dirname(root), `oag-worktree-${Date.now()}`);
    tempPaths.push(worktreePath);
    runGit(root, ["worktree", "add", "--quiet", worktreePath, "HEAD"]);

    expect(fs.lstatSync(path.join(worktreePath, ".git")).isFile()).toBe(true);

    fs.mkdirSync(path.join(worktreePath, "dist"), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "dist", "bundle.js"), "console.log('ignored');\n");

    const tracked = listHarnessTrackedGeneratedPaths(worktreePath);
    expect(tracked).not.toContain("dist/bundle.js");
  });
});
