/**
 * Slice 3B correction: fail-safe cache migration + explicit T34/T39–T41.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  type UnifiedCodeGraph,
} from "@openagentgraph/shared";
import {
  createDefaultScanPolicy,
  fingerprintScanPolicy,
  SCAN_POLICY_SCHEMA_VERSION,
} from "./scanPolicy.js";
import { buildGraphIncrementalManifest } from "@openagentgraph/shared/graphIncremental";
import { loadWorkspaceUnifiedGraph } from "./cli/graphWorkspace.js";
import { runKernelWorkspaceScan } from "./scanner/kernel/scanKernel.js";
import { collectWorkspaceFileFingerprints } from "./scanner/kernel/graphFingerprints.js";
import { GRAPH_INCREMENTAL_TOOL_VERSION, inputCoverageFromFingerprints } from "./scanner/kernel/graphIncrementalScan.js";

const tempRoots: string[] = [];
const SB = path.resolve(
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

function materializeSb() {
  const dest = mkTemp("oag-cache-sb-");
  fs.cpSync(SB, dest, { recursive: true });
  fs.cpSync(
    path.join(dest, "vendor-src", "dot-git-fixture"),
    path.join(dest, "vendor-src", ".git"),
    { recursive: true }
  );
  return dest;
}

function makeUnignoredNested(gitShape: "dir" | "file" | "symlink" | "case" = "dir") {
  const root = mkTemp("oag-un-");
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  fs.mkdirSync(path.join(root, "nested-lib", "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "nested-lib", "src", "a.ts"), "export const a = 1;\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "root.ts"), "export const root = 1;\n");
  const markerName = gitShape === "case" ? ".GIT" : ".git";
  const gitMarker = path.join(root, "nested-lib", markerName);
  if (gitShape === "file") {
    fs.writeFileSync(gitMarker, "gitdir: /tmp/fake\n");
  } else if (gitShape === "symlink") {
    const target = path.join(root, "nested-lib", "git-target");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "HEAD"), "ref: refs/heads/main\n");
    try {
      fs.symlinkSync(target, gitMarker, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      // Caller decides skip; write file marker fallback only for non-T38 paths.
      throw error;
    }
  } else {
    fs.mkdirSync(gitMarker, { recursive: true });
    fs.writeFileSync(path.join(gitMarker, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(gitMarker, "config"), "[core]\n");
  }
  return root;
}

function hasPath(paths: Set<string>, needle: string) {
  for (const p of paths) {
    if (p.includes(needle)) return true;
  }
  return false;
}

function indexed(scan: Awaited<ReturnType<typeof runKernelWorkspaceScan>>) {
  return new Set(
    scan.unifiedGraph.nodes
      .map((n) => n.path)
      .filter((p): p is string => Boolean(p))
      .map((p) => p.replace(/\\/g, "/"))
  );
}

async function writeLegacyCacheWithoutPolicy(workspace: string, graph: UnifiedCodeGraph) {
  const oag = path.join(workspace, ".oag");
  fs.mkdirSync(oag, { recursive: true });
  // Strip any policy fields to simulate pre-3B cache.
  const legacy = { ...graph };
  delete (legacy as { scanPolicyFingerprint?: string }).scanPolicyFingerprint;
  delete (legacy as { scanPolicy?: unknown }).scanPolicy;
  fs.writeFileSync(path.join(oag, "graph.json"), JSON.stringify(legacy, null, 2));
  fs.writeFileSync(
    path.join(oag, "graph-manifest.json"),
    JSON.stringify({
      schemaVersion: "1",
      graphSchemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      incrementalToolVersion: "legacy",
      workspaceRoot: workspace,
      generatedAt: graph.generatedAt,
      primaryType: "typescript",
      activeScannerIds: ["typescript"],
      ignoreRuleFingerprint: "legacy",
      files: [],
    }, null, 2)
  );
}

describe("cache migration fail-safe (Slice 3B correction)", () => {
  it("CACHE-LEGACY: old cache without policy metadata is not reused (even for default policy)", async () => {
    const workspace = materializeSb();
    // Simulate dockerignore-era cache: graph missing tests (write a minimal fake graph).
    const fakeGraph: UnifiedCodeGraph = {
      schemaVersion: CODE_GRAPH_SCHEMA_VERSION,
      workspaceRoot: workspace,
      generatedAt: new Date().toISOString(),
      activeScannerIds: ["typescript"],
      diagnostics: ["legacy dockerignore-era cache"],
      nodes: [
        { id: "n1", kind: "code_file", label: "main.ts", path: "src/main.ts" },
      ],
      edges: [],
    };
    await writeLegacyCacheWithoutPolicy(workspace, fakeGraph);

    const loaded = await loadWorkspaceUnifiedGraph(workspace, {
      scanPolicy: createDefaultScanPolicy(),
    });
    expect(loaded.fromCache).toBe(false);
    expect(loaded.cacheReasons?.join("\n")).toMatch(/scan policy/i);
    const paths = new Set(
      loaded.graph.nodes.map((n) => n.path).filter(Boolean).map((p) => String(p).replace(/\\/g, "/"))
    );
    expect(hasPath(paths, "tests/fileCapabilities.security.test.ts")).toBe(true);
    expect(hasPath(paths, "docs/security-overview.md")).toBe(true);
  });

  it("CACHE-MISMATCH: fingerprint mismatch forces rescan", async () => {
    const workspace = materializeSb();
    const defaultScan = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy(),
    });
    const oag = path.join(workspace, ".oag");
    fs.mkdirSync(oag, { recursive: true });
    const graphWithPolicy = {
      ...defaultScan.unifiedGraph,
      scanPolicyFingerprint: defaultScan.scanPolicyFingerprint,
      scanPolicy: defaultScan.scanPolicy,
    };
    fs.writeFileSync(path.join(oag, "graph.json"), JSON.stringify(graphWithPolicy, null, 2));
    fs.writeFileSync(
      path.join(oag, "graph-manifest.json"),
      JSON.stringify({
        schemaVersion: "1",
        graphSchemaVersion: CODE_GRAPH_SCHEMA_VERSION,
        incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
        workspaceRoot: workspace,
        generatedAt: defaultScan.unifiedGraph.generatedAt,
        primaryType: defaultScan.kernelProfile.primaryType,
        activeScannerIds: defaultScan.kernelProfile.activeScannerIds,
        ignoreRuleFingerprint: "x",
        scanPolicyFingerprint: defaultScan.scanPolicyFingerprint,
        scanPolicySchemaVersion: SCAN_POLICY_SCHEMA_VERSION,
        files: [],
      }, null, 2)
    );

    const dockerPolicy = createDefaultScanPolicy({
      ignoreSources: ["gitignore", "oagignore", "dockerignore"],
    });
    const loaded = await loadWorkspaceUnifiedGraph(workspace, { scanPolicy: dockerPolicy });
    expect(loaded.fromCache).toBe(false);
    expect(loaded.cacheReasons?.join("\n")).toMatch(/scan policy/i);
    expect(loaded.scanPolicyFingerprint).toBe(fingerprintScanPolicy(dockerPolicy));
  });

  it("CACHE-SCHEMA: schema mismatch forces rescan", async () => {
    const workspace = materializeSb();
    const scan = await runKernelWorkspaceScan(workspace);
    const oag = path.join(workspace, ".oag");
    fs.mkdirSync(oag, { recursive: true });
    fs.writeFileSync(
      path.join(oag, "graph.json"),
      JSON.stringify({
        ...scan.unifiedGraph,
        scanPolicyFingerprint: scan.scanPolicyFingerprint,
        scanPolicy: { ...scan.scanPolicy, schemaVersion: "0.9" },
        metadata: {
          scanPolicyFingerprint: scan.scanPolicyFingerprint,
          scanPolicySchemaVersion: "0.9",
        },
      }, null, 2)
    );
    fs.writeFileSync(
      path.join(oag, "graph-manifest.json"),
      JSON.stringify({
        schemaVersion: "1",
        graphSchemaVersion: CODE_GRAPH_SCHEMA_VERSION,
        incrementalToolVersion: "x",
        workspaceRoot: workspace,
        generatedAt: scan.unifiedGraph.generatedAt,
        primaryType: "typescript",
        activeScannerIds: [],
        ignoreRuleFingerprint: "x",
        scanPolicyFingerprint: scan.scanPolicyFingerprint,
        scanPolicySchemaVersion: "0.9",
        files: [],
      }, null, 2)
    );
    const loaded = await loadWorkspaceUnifiedGraph(workspace, {
      scanPolicy: createDefaultScanPolicy(),
    });
    expect(loaded.fromCache).toBe(false);
    expect(loaded.cacheReasons?.join("\n")).toMatch(/scan policy/i);
  });

  it("CACHE-HIT: matching schema/fingerprint reuses cache", async () => {
    const workspace = materializeSb();
    const policy = createDefaultScanPolicy();
    // Genuine, complete input evidence captured before the scan (as export/update record it).
    const fingerprints = await collectWorkspaceFileFingerprints(workspace, { scanPolicy: policy });
    const scan = await runKernelWorkspaceScan(workspace, { scanPolicy: policy });
    const oag = path.join(workspace, ".oag");
    fs.mkdirSync(oag, { recursive: true });
    fs.writeFileSync(
      path.join(oag, "graph.json"),
      JSON.stringify({
        ...scan.unifiedGraph,
        scanPolicyFingerprint: scan.scanPolicyFingerprint,
        scanPolicy: scan.scanPolicy,
      }, null, 2)
    );
    fs.writeFileSync(
      path.join(oag, "graph-manifest.json"),
      JSON.stringify(buildGraphIncrementalManifest({
        graph: scan.unifiedGraph,
        kernelProfile: scan.kernelProfile,
        incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
        ignoreRuleFingerprint: fingerprints.ignoreRuleFingerprint,
        files: fingerprints.files,
        scanPolicyFingerprint: scan.scanPolicyFingerprint,
        scanPolicySchemaVersion: SCAN_POLICY_SCHEMA_VERSION,
        inputCoverage: inputCoverageFromFingerprints(fingerprints),
      }), null, 2)
    );

    const loaded = await loadWorkspaceUnifiedGraph(workspace, { scanPolicy: policy });
    expect(loaded.fromCache).toBe(true);
    expect(loaded.scanPolicyFingerprint).toBe(scan.scanPolicyFingerprint);
  });
});

describe("explicit truth-table rows (correction)", () => {
  it("T34: flag true + include vendor-src/** admits root-gitignored nested source", async () => {
    const workspace = materializeSb();
    const scan = await runKernelWorkspaceScan(workspace, {
      scanPolicy: createDefaultScanPolicy({
        includeNestedRepositories: true,
        includes: [{ pattern: "vendor-src/**", raw: "vendor-src/**", origin: "cli_include" }],
      }),
    });
    expect(hasPath(indexed(scan), "vendor-src/lib/nested.ts")).toBe(true);
    expect(hasPath(indexed(scan), "vendor-src/.git")).toBe(false);
  });

  it("T39: path under nested .git/ is never indexed", async () => {
    const root = makeUnignoredNested("dir");
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(hasPath(indexed(scan), "nested-lib/src/a.ts")).toBe(true);
    expect(hasPath(indexed(scan), "nested-lib/.git/HEAD")).toBe(false);
    expect(hasPath(indexed(scan), "nested-lib/.git/config")).toBe(false);
  });

  it("T40: default nested root skip sample uses nested_repo_blocked", async () => {
    const root = makeUnignoredNested("dir");
    const scan = await runKernelWorkspaceScan(root);
    expect(hasPath(indexed(scan), "nested-lib/src/a.ts")).toBe(false);
    expect(
      scan.scanPolicyDiagnostics?.nestedRepositories.skipped.some(
        (s) => s.reason === "nested_repo_blocked"
      )
    ).toBe(true);
    const sample = scan.scanPolicyDiagnostics?.samples.find(
      (s) => s.path.includes("nested-lib") && s.action === "skip"
    );
    expect(sample?.source).toBe("nested_repo_policy");
  });

  it("T41: flag admits nested root into nestedRepositories.included", async () => {
    const root = makeUnignoredNested("dir");
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(
      scan.scanPolicyDiagnostics?.nestedRepositories.included.some((p) => p.includes("nested-lib"))
    ).toBe(true);
  });

  it("T36/T37: .git directory and file markers never scanned", async () => {
    const dirRoot = makeUnignoredNested("dir");
    const fileRoot = makeUnignoredNested("file");
    for (const root of [dirRoot, fileRoot]) {
      const scan = await runKernelWorkspaceScan(root, {
        scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
      });
      expect(hasPath(indexed(scan), "nested-lib/src/a.ts")).toBe(true);
      expect(hasPath(indexed(scan), "nested-lib/.git")).toBe(false);
    }
  });

  it("T38: .git symlink/junction marker never scanned", async (ctx) => {
    let root: string;
    try {
      root = makeUnignoredNested("symlink");
    } catch {
      ctx.skip("OS/permissions cannot create symlink/junction for T38");
      return;
    }
    if (!fs.existsSync(path.join(root, "nested-lib", ".git"))) {
      ctx.skip("OS/permissions cannot create symlink/junction for T38");
      return;
    }
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(hasPath(indexed(scan), "nested-lib/src/a.ts")).toBe(true);
    expect(hasPath(indexed(scan), "nested-lib/.git")).toBe(false);
  });

  it("git metadata case variant (.GIT) is skipped", async () => {
    // On Windows FS is often case-insensitive; still ensure segment detection works.
    const root = makeUnignoredNested("case");
    const scan = await runKernelWorkspaceScan(root, {
      scanPolicy: createDefaultScanPolicy({ includeNestedRepositories: true }),
    });
    expect(hasPath(indexed(scan), "nested-lib/src/a.ts")).toBe(true);
    // Either path casing of marker must not be indexed
    expect([...indexed(scan)].some((p) => /nested-lib\/\.git/i.test(p) && p.includes("HEAD"))).toBe(false);
  });
});
