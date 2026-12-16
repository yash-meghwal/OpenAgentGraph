/**
 * Root-.gitignore fallback used by the generated-output walk when Git's file list is unavailable.
 *
 * Observed only through the published diagnostic listHarnessGitignoreMissingPatterns, with Git forced unavailable at
 * the child_process boundary (every other subprocess launch is blocked). Each probe workspace holds one generated file
 * inside a `dist` directory, so "dist/" is reported as unprotected exactly when the walk does not ignore that file or
 * one of its ancestor directories. Every probe is first shown to be reported without any pattern.
 *
 * Expected behaviour (the supported subset, fixed before the production change):
 * - `*` matches any run of characters other than `/`, including none; `?` matches exactly one such character;
 * - `**` as a whole path component matches any number of directories, including none;
 * - every other character is literal, so regular-expression metacharacters never act as operators;
 * - a leading `/` or any other `/` anchors the pattern to the workspace root; otherwise it matches a name at any depth;
 * - a trailing `/` matches directories only; a path is ignored when it or an ancestor directory matches;
 * - unsupported syntax (character classes, backslash escapes) never throws and never ignores everything.
 * This is an approximation, not Git's ignore engine (no negation precedence, no nested .gitignore files).
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { listHarnessGitignoreMissingPatterns } from "./graphHarnessMetadata.js";

const guard = vi.hoisted(() => ({ gitCalls: 0, blocked: [] as string[] }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const execFileSync = ((command: string) => {
    if (command !== "git") {
      guard.blocked.push(command);
      throw new Error(`Unexpected subprocess blocked by test guard: ${command}`);
    }
    guard.gitCalls += 1;
    throw Object.assign(new Error("fatal: not a git repository (simulated)"), { status: 128 });
  }) as unknown as typeof actual.execFileSync;
  const block = (name: string) => ((...args: unknown[]) => {
    guard.blocked.push(`${name}:${String(args[0] ?? "")}`);
    throw new Error(`Unexpected subprocess blocked by test guard: ${name}`);
  }) as never;
  const guarded = {
    execFileSync,
    spawn: block("spawn"),
    spawnSync: block("spawnSync"),
    execFile: block("execFile"),
    exec: block("exec"),
    execSync: block("execSync"),
    fork: block("fork"),
  };
  return { ...actual, ...guarded, default: { ...actual, ...guarded } };
});

const PREFIX = "oag-gitignore-fallback-";
const owned: string[] = [];

afterEach(() => {
  const tmp = path.resolve(os.tmpdir());
  for (const root of owned.splice(0)) {
    const resolved = path.resolve(root);
    // Remove only this suite's own validated temp workspaces.
    if (path.dirname(resolved) === tmp && path.basename(resolved).startsWith(PREFIX)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  expect(guard.blocked).toEqual([]);
  expect(guard.gitCalls).toBeGreaterThan(0);
});

function workspace(gitignore: string | undefined, files: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  owned.push(root);
  if (gitignore !== undefined) fs.writeFileSync(path.join(root, ".gitignore"), gitignore, "utf8");
  for (const rel of files) {
    const target = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "generated\n", "utf8");
  }
  return root;
}

function reported(gitignore: string | undefined, files: string[]) {
  return listHarnessGitignoreMissingPatterns(workspace(gitignore, files));
}

/** Whether the fallback ignores `probe` (a generated file in a `dist` directory) under the single `pattern`. */
function ignores(pattern: string, probe: string) {
  expect(probe.split("/"), probe).toContain("dist");
  expect(reported(undefined, [probe]), `${probe} is reported without any pattern`).toContain("dist/");
  return !reported(`${pattern}\n`, [probe]).includes("dist/");
}

function check(pattern: string, expected: Record<string, boolean>) {
  const actual = Object.fromEntries(Object.keys(expected).map((probe) => [probe, ignores(pattern, probe)]));
  expect(actual, `pattern ${pattern}`).toEqual(expected);
}

describe("mid-path ** (the failing pilot line)", () => {
  it("matches zero, one and several intervening directories, and nothing similar", () => {
    check("tests/fixtures/graph/**/GRAPH_REPORT.md", {
      "tests/fixtures/graph/GRAPH_REPORT.md/dist/probe.js": true,
      "tests/fixtures/graph/demo/GRAPH_REPORT.md/dist/probe.js": true,
      "tests/fixtures/graph/a/b/c/GRAPH_REPORT.md/dist/probe.js": true,
      "tests/fixtures/graph/demo/dist/GRAPH_REPORT.md": true,
      "tests/fixtures/graphs/GRAPH_REPORT.md/dist/probe.js": false,
      "tests/fixtures/GRAPH_REPORT.md/dist/probe.js": false,
      "nested/tests/fixtures/graph/GRAPH_REPORT.md/dist/probe.js": false,
      "tests/fixtures/graph/demo/GRAPH_REPORTxmd/dist/probe.js": false,
      "tests/fixtures/graph/demo/GRAPH_REPORT.md.bak/dist/probe.js": false,
      "tests/fixtures/graph/demo/dist/OTHER_REPORT.md": false,
    });
  });

  it("combines with a directory-only pattern", () => {
    check("pkg/**/cache/", {
      "pkg/cache/dist/probe.js": true,
      "pkg/a/b/cache/dist/probe.js": true,
      "pkg/a/dist/cache": false,
      "other/pkg/cache/dist/probe.js": false,
    });
  });
});

describe("leading and trailing **", () => {
  it("leading **/ matches the name at the root or any depth", () => {
    check("**/cache", {
      "cache/dist/probe.js": true,
      "a/b/cache/dist/probe.js": true,
      "a/cachex/dist/probe.js": false,
      "a/mycache/dist/probe.js": false,
    });
  });

  it("trailing /** matches everything inside the anchored directory", () => {
    check("vendor/**", {
      "vendor/dist/probe.js": true,
      "vendor/a/b/dist/probe.js": true,
      "vendors/dist/probe.js": false,
      "x/vendor/dist/probe.js": false,
    });
  });
});

describe("* and ? stay within one path segment", () => {
  it("* matches zero or more characters of a name", () => {
    check("out-*", {
      "out-/dist/probe.js": true,
      "out-prod/dist/probe.js": true,
      "a/out-x/dist/probe.js": true,
      "out/dist/probe.js": false,
      "xout-prod/dist/probe.js": false,
    });
    check("*.map", {
      "a/dist/app.js.map": true,
      "a/dist/.map": true,
      "a/dist/app.js": false,
      "a/dist/app.mapx": false,
    });
  });

  it("* never crosses a directory separator", () => {
    check("pkg/*/cache", {
      "pkg/a/cache/dist/probe.js": true,
      "pkg/cache/dist/probe.js": false,
      "pkg/a/b/cache/dist/probe.js": false,
    });
  });

  it("? matches exactly one character other than /", () => {
    check("tmp?", {
      "tmp1/dist/probe.js": true,
      "a/tmpx/dist/probe.js": true,
      "tmp/dist/probe.js": false,
      "tmp12/dist/probe.js": false,
    });
    check("a?b", {
      "axb/dist/probe.js": true,
      "a/b/dist/probe.js": false,
      "ab/dist/probe.js": false,
    });
  });
});

describe("regular-expression metacharacters are literal", () => {
  it("treats + . ( ) $ { } ^ as plain characters", () => {
    check("a+b", { "a+b/dist/probe.js": true, "aab/dist/probe.js": false, "ab/dist/probe.js": false });
    check("v1.2", { "v1.2/dist/probe.js": true, "v1x2/dist/probe.js": false });
    check("(cache)", { "(cache)/dist/probe.js": true, "cache/dist/probe.js": false });
    check("$tmp{1}^", { "$tmp{1}^/dist/probe.js": true, "tmp/dist/probe.js": false, "tmp1/dist/probe.js": false });
  });
});

describe("anchoring, name scope, directory-only patterns and component boundaries", () => {
  it("a leading slash anchors to the workspace root", () => {
    check("/top", { "top/dist/probe.js": true, "a/top/dist/probe.js": false });
  });

  it("a slash-free pattern matches a whole name at any depth", () => {
    check("deep", {
      "deep/dist/probe.js": true,
      "a/b/deep/dist/probe.js": true,
      "a/deeper/dist/probe.js": false,
      "a/xdeep/dist/probe.js": false,
    });
  });

  it("an inner slash anchors to the workspace root", () => {
    check("a/deep", { "a/deep/dist/probe.js": true, "x/a/deep/dist/probe.js": false });
  });

  it("a trailing slash matches a directory but not a regular file with the same name", () => {
    check("report/", { "x/report/dist/probe.js": true, "x/dist/report": false });
    check("report", { "x/report/dist/probe.js": true, "x/dist/report": true });
  });
});

describe("unsupported or malformed syntax", () => {
  it("never throws, never matches everything, and covers nothing", () => {
    check("*.py[cod]", { "a/dist/m.pyc": false, "a/dist/m.py[cod]": false });
    check("\\#notes", { "#notes/dist/probe.js": false });
    check("[", { "a/dist/probe.js": false });
    check("/", { "a/dist/probe.js": false });
  });

  it("keeps the other rules and unrelated generated-file evidence", () => {
    expect(reported("[\n*.py[cod]\n\\#x\nout-*\n", ["out-a/dist/p.js", "build/b.js"])).toEqual(["build/"]);
  });
});
