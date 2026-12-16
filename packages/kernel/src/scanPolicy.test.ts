/**
 * Slice 3B scan-policy truth table T1–T44 + unit coverage.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDefaultScanPolicy,
  fingerprintScanPolicy,
  matchCliPattern,
  normalizeCliPathPattern,
  normalizeIgnoreSources,
  parseScanPolicyFromArgv,
  parseScanPolicyFromUnknown,
} from "./scanPolicy.js";
import { IgnoreEngine } from "./scanner/kernel/ignoreEngine.js";
import { runKernelWorkspaceScan } from "./scanner/kernel/scanKernel.js";

const tempRoots: string[] = [];

const SB_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../tests/fixtures/graph/fixture-sourcebrief-security"
);

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTemp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function materializeSourceBrief() {
  const destination = mkTemp("oag-sb-");
  fs.cpSync(SB_FIXTURE, destination, { recursive: true });
  const nestedGit = path.join(destination, "vendor-src", ".git");
  const template = path.join(destination, "vendor-src", "dot-git-fixture");
  fs.cpSync(template, nestedGit, { recursive: true });
  return destination;
}

function makeUnignoredNested(layout: {
  gitShape: "dir" | "file" | "symlink";
} = { gitShape: "dir" }) {
  const root = mkTemp("oag-un-");
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  fs.mkdirSync(path.join(root, "nested-lib", "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "nested-lib", "src", "a.ts"), "export const a = 1;\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "root.ts"), "export const root = 1;\n");
  const gitMarker = path.join(root, "nested-lib", ".git");
  if (layout.gitShape === "dir") {
    fs.mkdirSync(gitMarker, { recursive: true });
    fs.writeFileSync(path.join(gitMarker, "HEAD"), "ref: refs/heads/main\n");
  } else if (layout.gitShape === "file") {
    fs.writeFileSync(gitMarker, "gitdir: /tmp/fake-gitdir\n");
  } else {
    const target = path.join(root, "nested-lib", "dot-git-target");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "HEAD"), "ref: refs/heads/main\n");
    try {
      fs.symlinkSync(target, gitMarker, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Fallback: file marker if symlink creation fails
      fs.writeFileSync(gitMarker, "gitdir: ./dot-git-target\n");
    }
  }
  return root;
}

function indexedPaths(scan: Awaited<ReturnType<typeof runKernelWorkspaceScan>>) {
  return new Set(
    scan.unifiedGraph.nodes
      .map((node) => node.path)
      .filter((value): value is string => Boolean(value))
      .map((value) => value.replace(/\\/g, "/"))
  );
}

function hasPath(paths: Set<string>, relative: string) {
  if (paths.has(relative)) return true;
  for (const entry of paths) {
    if (entry === relative || entry.endsWith(`/${relative}`) || entry.includes(relative)) return true;
  }
  return false;
}

describe("scanPolicy unit (parse/fingerprint/glob)", () => {
  it("T17 rejects escape include", () => {
    const { errors } = parseScanPolicyFromArgv(["--include", "../outside"]);
    expect(errors.some((e) => /escapes workspace/i.test(e))).toBe(true);
  });

  it("T18 rejects absolute include", () => {
    const { errors } = parseScanPolicyFromArgv(["--include", "/abs/path"]);
    expect(errors.some((e) => /absolute paths/i.test(e))).toBe(true);
  });

  it("T28 rejects unknown ignore source", () => {
    expect(() => normalizeIgnoreSources(["foo"])).toThrow(/Invalid --ignore-sources/);
  });

  it("T29 rejects CLI ! negation", () => {
    expect(() => normalizeCliPathPattern("!foo", "cli_include")).toThrow(/negation is not supported/);
  });

  it("T30 dedupes duplicate includes", () => {
    const { policy } = parseScanPolicyFromArgv([
      "--include",
      "vendor-src/**",
      "--include",
      "vendor-src/**",
    ]);
    expect(policy.includes).toHaveLength(1);
  });

  it("T43 fingerprint ignores raw text", () => {
    const a = createDefaultScanPolicy({
      includes: [{ pattern: "vendor-src/**", raw: "vendor-src/**", origin: "cli_include" }],
    });
    const b = createDefaultScanPolicy({
      includes: [{ pattern: "vendor-src/**", raw: "./vendor-src/**", origin: "cli_include" }],
    });
    expect(fingerprintScanPolicy(a)).toBe(fingerprintScanPolicy(b));
  });

  it("T44 fingerprint changes when sources change", () => {
    const a = createDefaultScanPolicy();
    const b = createDefaultScanPolicy({
      ignoreSources: ["gitignore", "oagignore", "dockerignore"],
    });
    expect(fingerprintScanPolicy(a)).not.toBe(fingerprintScanPolicy(b));
  });

  it("matchCliPattern covers ** and basename", () => {
    expect(matchCliPattern("vendor-src/**", "vendor-src/lib/nested.ts")).toBe(true);
    expect(matchCliPattern("tests/**", "tests/fileCapabilities.security.test.ts")).toBe(true);
    expect(matchCliPattern("nested.ts", "vendor-src/lib/nested.ts")).toBe(true);
  });

  it("parseScanPolicyFromUnknown validates API body", () => {
    const policy = parseScanPolicyFromUnknown({
      ignoreSources: ["gitignore"],
      includes: ["src/**"],
      includeNestedRepositories: true,
    });
    expect(policy.ignoreSources).toEqual(["gitignore"]);
    expect(policy.includes[0]?.origin).toBe("api_include");
    expect(policy.includeNestedRepositories).toBe(true);
  });
});

describe("IgnoreEngine default sources (dockerignore off)", () => {
  it("default load does not apply dockerignore (D3 desired)", async () => {
    const engine = await IgnoreEngine.load(SB_FIXTURE);
    expect(engine.selectedSources).toEqual(["gitignore", "oagignore"]);
    expect(engine.shouldSkip("tests/fileCapabilities.security.test.ts", false)).toBeNull();
    expect(engine.shouldSkip("docs/security-overview.md", false)).toBeNull();
    expect(engine.shouldSkip("src/main.ts", false)).toBeNull();
    expect(engine.shouldSkip("vendor-src/lib/nested.ts", false)?.reason).toBe("gitignore");
  });

  it("dockerignore opt-in applies docker patterns", async () => {
    const engine = await IgnoreEngine.load(SB_FIXTURE, {
      sources: ["gitignore", "oagignore", "dockerignore"],
    });
    expect(engine.shouldSkip("tests/fileCapabilities.security.test.ts", false)?.reason).toBe("dockerignore");
    expect(engine.shouldSkip("docs/security-overview.md", false)?.reason).toBe("dockerignore");
  });

  it(".git uses git_metadata reason", async () => {
    const workspace = materializeSourceBrief();
    const engine = await IgnoreEngine.load(workspace);
    expect(engine.shouldSkip("vendor-src/.git", true)?.reason).toBe("git_metadata");
    expect(engine.shouldSkip("vendor-src/.git/HEAD", false)?.reason).toBe("git_metadata");
  });
});

describe("SourceBrief scan policy truth table (T1–T26, T34)", () => {
  it("T1–T7 default policy coverage", async () => {
    const workspace = materializeSourceBrief();
    const scan = await runKernelWorkspaceScan(workspace);
    const paths = indexedPaths(scan);

    expect(hasPath(paths, "tests/fileCapabilities.security.test.ts")).toBe(true); // T1
    expect(hasPath(paths, "docs/security-overview.md")).toBe(true); // T2
    expect(hasPath(paths, "samples/sample-policy.ts")).toBe(true); // T4
    expect(hasPath(paths, "src/main.ts")).toBe(true); // T5
    expect(hasPath(paths, "vendor-src/lib/nested.ts")).toBe(false); // T6
    expect(hasPath(paths, "vendor-src/.git/HEAD")).toBe(false); // T7
    // T3: reports JSON typically extension-filtered, not dockerignore-excluded
    const skip = scan.scanPolicyDiagnostics?.samples.find((s) => s.path.includes("reports/"));
    if (skip) {
      expect(skip.source).not.toBe("ignore_source");
    }
    expect(scan.scanPlan.summary.skippedCountsByReason?.dockerignore ?? 0).toBe(0);
  });

  it("T8–T10 dockerignore opt-in", async () => {
    const workspace = materializeSourceBrief();
    const scan = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        ignoreSources: ["gitignore", "oagignore", "dockerignore"],
      }),
    });
    const paths = indexedPaths(scan);
    expect(hasPath(paths, "tests/fileCapabilities.security.test.ts")).toBe(false);
    expect(hasPath(paths, "docs/security-overview.md")).toBe(false);
    expect(hasPath(paths, "src/main.ts")).toBe(true);
    expect((scan.scanPlan.summary.skippedCountsByReason?.dockerignore ?? 0) > 0).toBe(true);
  });

  it("T11–T14 include and nested flag vs gitignore", async () => {
    const workspace = materializeSourceBrief();
    const withInclude = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        includes: [{ pattern: "vendor-src/**", raw: "vendor-src/**", origin: "cli_include" }],
      }),
    });
    const pathsInclude = indexedPaths(withInclude);
    expect(hasPath(pathsInclude, "vendor-src/lib/nested.ts")).toBe(true); // T11
    expect(hasPath(pathsInclude, "vendor-src/.git/HEAD")).toBe(false); // T12
    // T25 provenance
    const sample = withInclude.scanPolicyDiagnostics?.samples.find(
      (s) => s.path.includes("vendor-src/lib/nested.ts") && s.source === "explicit_include"
    );
    expect(sample?.overridden?.wouldHaveSkippedBy).toBeTruthy();

    const withBoth = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        includes: [{ pattern: "vendor-src/**", raw: "vendor-src/**", origin: "cli_include" }],
        includeNestedRepositories: true,
      }),
    });
    expect(hasPath(indexedPaths(withBoth), "vendor-src/lib/nested.ts")).toBe(true); // T13 / T34

    const flagOnly = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(hasPath(indexedPaths(flagOnly), "vendor-src/lib/nested.ts")).toBe(false); // T14
  });

  it("T15–T16 exclude beats include", async () => {
    const workspace = materializeSourceBrief();
    const t15 = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        includes: [{ pattern: "tests/**", raw: "tests/**", origin: "cli_include" }],
        excludes: [{ pattern: "tests/**", raw: "tests/**", origin: "cli_exclude" }],
      }),
    });
    expect(hasPath(indexedPaths(t15), "tests/fileCapabilities.security.test.ts")).toBe(false);

    const t16 = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        excludes: [{ pattern: "src/**", raw: "src/**", origin: "cli_exclude" }],
        includes: [{ pattern: "src/main.ts", raw: "src/main.ts", origin: "cli_include" }],
      }),
    });
    expect(hasPath(indexedPaths(t16), "src/main.ts")).toBe(false);
  });

  it("T19 include cannot admit .git", async () => {
    const workspace = materializeSourceBrief();
    // Admit the nested tree so .git is actually visited, then prove .git stays excluded.
    const scan = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        includes: [
          { pattern: "vendor-src/**", raw: "vendor-src/**", origin: "cli_include" },
          { pattern: "vendor-src/.git/**", raw: "vendor-src/.git/**", origin: "cli_include" },
        ],
      }),
    });
    expect(hasPath(indexedPaths(scan), "vendor-src/lib/nested.ts")).toBe(true);
    expect(hasPath(indexedPaths(scan), "vendor-src/.git/HEAD")).toBe(false);
    expect((scan.scanPlan.summary.skippedCountsByReason?.git_metadata ?? 0) > 0).toBe(true);
  });

  it("T21 include recovers global dist/", async () => {
    const root = mkTemp("oag-dist-");
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "dist", "foo.ts"), "export const foo = 1;\n");
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
    const blocked = await runKernelWorkspaceScan(root);
    expect(hasPath(indexedPaths(blocked), "dist/foo.ts")).toBe(false);
    const admitted = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({
        includes: [{ pattern: "dist/**", raw: "dist/**", origin: "cli_include" }],
      }),
    });
    expect(hasPath(indexedPaths(admitted), "dist/foo.ts")).toBe(true);
  });

  it("T22 breaker remains terminal", async () => {
    const root = mkTemp("oag-brk-");
    fs.mkdirSync(path.join(root, "large-tree"), { recursive: true });
    for (let i = 0; i < 8; i += 1) {
      fs.writeFileSync(path.join(root, "large-tree", `f${i}.ts`), `export const v${i} = ${i};\n`);
    }
    const scan = await runKernelWorkspaceScan(root, {
      scanLimits: { maxFiles: 2 },
      scanPolicy: createDefaultScanPolicy({
        includes: [{ pattern: "large-tree/**", raw: "large-tree/**", origin: "cli_include" }],
      }),
    });
    expect(scan.scanPlan.summary.partial).toBe(true);
    expect((scan.scanPlan.summary.skippedCountsByReason?.breaker ?? 0) > 0).toBe(true);
  });

  it("T23 requestedCoverage hard warning when dockerignore excludes tests", async () => {
    const workspace = materializeSourceBrief();
    const scan = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        ignoreSources: ["gitignore", "oagignore", "dockerignore"],
        requestedCoverage: {
          kinds: ["tests"],
          paths: ["tests/fileCapabilities.security.test.ts"],
        },
      }),
    });
    const coverage = scan.scanPolicyDiagnostics?.coverage ?? [];
    expect(coverage.some((c) => c.hardWarning && (c.kind === "tests" || c.path?.includes("tests/")))).toBe(true);
    expect(coverage.some((c) => c.status === "excluded")).toBe(true);
  });

  it("T24 missing path is not_found not excluded", async () => {
    const workspace = materializeSourceBrief();
    const scan = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        requestedCoverage: { paths: ["tests/nope.test.ts"] },
      }),
    });
    const entry = scan.scanPolicyDiagnostics?.coverage.find((c) => c.path === "tests/nope.test.ts");
    expect(entry?.status).toBe("missing");
    expect(entry?.reasonCode).toBe("not_found");
  });

  it("T20 symlink escape is rejected", async (ctx) => {
    const root = mkTemp("oag-link-");
    const outside = mkTemp("oag-out-");
    fs.writeFileSync(path.join(outside, "secret.ts"), "export const s = 1;\n");
    fs.writeFileSync(path.join(root, "safe.ts"), "export const safe = 1;\n");
    const linkPath = path.join(root, "escape-link");
    try {
      fs.symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
    } catch {
      ctx.skip("OS/permissions cannot create symlink/junction for T20");
      return;
    }
    const scan = await runKernelWorkspaceScan(root);
    expect(hasPath(indexedPaths(scan), "escape-link/secret.ts")).toBe(false);
    expect(
      (scan.scanPlan.summary.skippedCountsByReason?.symlink_escape ?? 0)
        + (scan.scanPlan.summary.skippedCountsByReason?.containment ?? 0) > 0
        || (scan.scanPolicyDiagnostics?.containmentRejections ?? 0) > 0
    ).toBe(true);
  });
});

describe("Unignored nested repository (T31–T42)", () => {
  it("T31 default blocks nested source", async () => {
    const root = makeUnignoredNested({ gitShape: "dir" });
    const scan = await runKernelWorkspaceScan(root);
    expect(hasPath(indexedPaths(scan), "nested-lib/src/a.ts")).toBe(false);
    expect((scan.scanPlan.summary.skippedCountsByReason?.nested_repo_blocked ?? 0) > 0).toBe(true);
    // T40
    expect(
      scan.scanPolicyDiagnostics?.nestedRepositories.skipped.some((s) => s.reason === "nested_repo_blocked")
    ).toBe(true);
  });

  it("T32 flag admits nested source", async () => {
    const root = makeUnignoredNested({ gitShape: "dir" });
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(hasPath(indexedPaths(scan), "nested-lib/src/a.ts")).toBe(true);
    // T41
    expect(scan.scanPolicyDiagnostics?.nestedRepositories.included.some((p) => p.includes("nested-lib"))).toBe(true);
    // T36 .git still absent
    expect(hasPath(indexedPaths(scan), "nested-lib/.git/HEAD")).toBe(false);
  });

  it("T33 include admits nested without flag", async () => {
    const root = makeUnignoredNested({ gitShape: "dir" });
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({
        includes: [{ pattern: "nested-lib/**", raw: "nested-lib/**", origin: "cli_include" }],
      }),
    });
    expect(hasPath(indexedPaths(scan), "nested-lib/src/a.ts")).toBe(true);
  });

  it("T35 exclude wins over flag+include", async () => {
    const root = makeUnignoredNested({ gitShape: "dir" });
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({
        includeNestedRepositories: true,
        includes: [{ pattern: "nested-lib/**", raw: "nested-lib/**", origin: "cli_include" }],
        excludes: [{ pattern: "nested-lib/**", raw: "nested-lib/**", origin: "cli_exclude" }],
      }),
    });
    expect(hasPath(indexedPaths(scan), "nested-lib/src/a.ts")).toBe(false);
  });

  it("T37 .git file marker never scanned", async () => {
    const root = makeUnignoredNested({ gitShape: "file" });
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(hasPath(indexedPaths(scan), "nested-lib/src/a.ts")).toBe(true);
    expect(hasPath(indexedPaths(scan), "nested-lib/.git")).toBe(false);
  });

  it("T38 .git symlink/junction marker never scanned", async () => {
    const root = makeUnignoredNested({ gitShape: "symlink" });
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(hasPath(indexedPaths(scan), "nested-lib/src/a.ts")).toBe(true);
    expect(hasPath(indexedPaths(scan), "nested-lib/.git/HEAD")).toBe(false);
  });

  it("T42 root-gitignored vendor is ignore_source not nested_repo_blocked", async () => {
    const workspace = materializeSourceBrief();
    const scan = await runKernelWorkspaceScan(workspace);
    const vendorSkip = scan.scanPolicyDiagnostics?.samples.find((s) =>
      s.path === "vendor-src" || s.path.startsWith("vendor-src/")
    );
    // vendor-src directory itself should be gitignore-skipped before nested detection
    expect(
      (scan.scanPlan.summary.skippedCountsByReason?.gitignore ?? 0) > 0
    ).toBe(true);
    if (vendorSkip) {
      expect(vendorSkip.source).toBe("ignore_source");
    }
  });
});

describe("T27 empty ignore sources still apply globals", () => {
  it("skips node_modules with empty ignoreSources", async () => {
    const root = mkTemp("oag-empty-ign-");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.ts"), "export {};\n");
    fs.writeFileSync(path.join(root, "src.ts"), "export const x = 1;\n");
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ ignoreSources: [] }),
    });
    expect(hasPath(indexedPaths(scan), "node_modules/pkg/index.ts")).toBe(false);
    expect(hasPath(indexedPaths(scan), "src.ts")).toBe(true);
  });
});
