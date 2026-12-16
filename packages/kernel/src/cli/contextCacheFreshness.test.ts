/**
 * Direct graph readers (graph:query, graph:context and every other loadWorkspaceUnifiedGraph caller)
 * must not serve a saved graph.json whose recorded inputs differ from, or cannot be verified against,
 * the current workspace; they fall back to an in-memory scan and never write artifacts.
 *
 * Real in-process export/load/query/context on owned disposable fixtures. The scanner is wrapped by a
 * pass-through spy (it only counts calls; one test injects a failure). Git is replaced at the existing
 * subprocess boundary (always "unavailable"); unreadable-input cases fail one named path at the existing
 * fs boundary. Fingerprints, coverage and planner comparisons are never mocked.
 */
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnifiedCodeGraph } from "@openagentgraph/shared";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { runGraphUpdateCli } from "./graphUpdate.js";
import { runGraphQueryCli } from "./graphQuery.js";
import { runGraphContextCli } from "./graphContext.js";
import { loadWorkspaceUnifiedGraph, readHandoffFreshness } from "./graphWorkspace.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { collectWorkspaceFileFingerprints } from "../scanner/kernel/graphFingerprints.js";
import { createDefaultScanPolicy } from "../scanPolicy.js";

vi.setConfig({ testTimeout: 90_000 });

const scanFault = vi.hoisted(() => ({ next: undefined as Error | undefined }));
vi.mock("../scanner/kernel/scanKernel.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../scanner/kernel/scanKernel.js")>();
  // Pass-through spy: the real scanner always runs unless a test arms a one-shot failure
  // (cleared before every test, so an unconsumed fault can never leak into the next one).
  const wrapped = async (...args: Parameters<typeof actual.runKernelWorkspaceScan>) => {
    const fault = scanFault.next;
    if (fault) {
      scanFault.next = undefined;
      throw fault;
    }
    return actual.runKernelWorkspaceScan(...args);
  };
  return { ...actual, runKernelWorkspaceScan: vi.fn(wrapped) };
});
const scanSpy = vi.mocked(runKernelWorkspaceScan);

vi.mock("../scanner/kernel/graphFingerprints.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../scanner/kernel/graphFingerprints.js")>();
  return { ...actual, collectWorkspaceFileFingerprints: vi.fn(actual.collectWorkspaceFileFingerprints) };
});
const fingerprintSpy = vi.mocked(collectWorkspaceFileFingerprints);

const guard = vi.hoisted(() => ({ blocked: [] as string[] }));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const execFileSync = ((command: string) => {
    if (command !== "git") {
      guard.blocked.push(command);
      throw new Error(`Unexpected subprocess blocked by test guard: ${command}`);
    }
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

const ALIASES = "config/aliases.json";
const aliasesText = (target: "a" | "b") =>
  `{"extends":"./base/strict.json","compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","paths":{"@lib/*":["../src/${target}/*"]}}}\n`;
/** The committed configuration-invalidation fixture (non-marker extends target holding the alias). */
const FIXTURE: Record<string, string> = {
  "package.json": '{"name":"oag-incremental-config-fixture","version":"0.0.0","private":true,"type":"module"}\n',
  "tsconfig.json": '{"extends":"./config/aliases.json","include":["src/**/*.ts","tests/**/*.ts"]}\n',
  [ALIASES]: aliasesText("a"),
  "config/base/strict.json": '{"compilerOptions":{"strict":true}}\n',
  "README.md": "# Incremental config fixture\n\nInvoices priced through an aliased pricing module.\n",
  "src/a/pricing.ts": "export function discountedTotal(subtotal: number, rate: number): number {\n  return subtotal * (1 - rate);\n}\n",
  "src/b/pricing.ts": "export function discountedTotal(subtotal: number, rate: number): number {\n  return Math.max(0, subtotal - rate * 100);\n}\n",
  "src/invoice.ts": 'import { discountedTotal } from "@lib/pricing.js";\nexport function invoiceTotal(subtotal: number): number {\n  return discountedTotal(subtotal, 0.1);\n}\n',
  "src/util/format.ts": "export function formatAmount(value: number): string {\n  return value.toFixed(2);\n}\n",
  "src/util/math.ts": "export function roundCents(value: number): number {\n  return Math.round(value * 100) / 100;\n}\n",
  "src/util/dates.ts": "export function isoDay(date: Date): string {\n  return date.toISOString().slice(0, 10);\n}\n",
  "src/util/strings.ts": "export function titleCase(value: string): string {\n  return value.charAt(0).toUpperCase() + value.slice(1);\n}\n",
  "tests/invoice.test.ts": 'import { invoiceTotal } from "../src/invoice.js";\nexport function testInvoiceTotal(): void {\n  if (invoiceTotal(100) !== 90) throw new Error("wrong invoice total");\n}\n',
};
/** Source-only edit: invoice gains an import of a NEW module and a new symbol; no config input changes. */
const REFUNDS = "export function refundTotal(total: number, share: number): number {\n  return total * share;\n}\n";
const INVOICE_WITH_REFUNDS = 'import { discountedTotal } from "@lib/pricing.js";\nimport { refundTotal } from "./refunds.js";\nexport function invoiceTotal(subtotal: number): number {\n  return discountedTotal(subtotal, 0.1);\n}\nexport function invoiceRefund(subtotal: number): number {\n  return refundTotal(invoiceTotal(subtotal), 0.5);\n}\n';

const PREFIX = "oag-cache-fresh-";
const owned: string[] = [];

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  owned.push(root);
  for (const [rel, text] of Object.entries(FIXTURE)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, "utf8");
  }
  return root;
}

beforeEach(() => {
  scanFault.next = undefined;
  scanSpy.mockClear();
  fingerprintSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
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
});

async function exportFull(root: string) {
  await runOfflineKernelGraphExport(root, { redactRoot: true });
  scanSpy.mockClear();
}

/** Every generated artifact (the whole .oag tree plus the root report) with its SHA-256. */
function artifacts(root: string) {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full).replace(/\\/g, "/")] = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    }
  };
  walk(path.join(root, ".oag"));
  const report = path.join(root, "GRAPH_REPORT.md");
  if (fs.existsSync(report)) out["GRAPH_REPORT.md"] = createHash("sha256").update(fs.readFileSync(report)).digest("hex");
  return out;
}

function dependsOn(graph: UnifiedCodeGraph) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  return graph.edges
    .filter((edge) => edge.kind === "depends_on")
    .map((edge) => `${byId.get(edge.sourceNodeId)?.path}->${byId.get(edge.targetNodeId)?.path}`)
    .sort();
}

function nodePaths(graph: UnifiedCodeGraph) {
  return new Set(graph.nodes.map((node) => node.path).filter((p): p is string => Boolean(p)));
}

const VOLATILE_KEYS = new Set(["generatedAt", "scannedAt", "createdAt", "updatedAt", "durationMs"]);
function stripVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !VOLATILE_KEYS.has(key))
      .map(([key, item]) => [key, stripVolatile(item)]));
  }
  return value;
}

/** Nodes and edges with only volatile timestamps removed; endpoints, kinds, provenance and metadata kept. */
function normalizedGraph(graph: UnifiedCodeGraph) {
  return {
    nodes: [...graph.nodes].sort((l, r) => l.id.localeCompare(r.id)).map(stripVolatile),
    edges: [...graph.edges].sort((l, r) => l.id.localeCompare(r.id)).map(stripVolatile),
  };
}

async function freshScan(root: string) {
  const scan = await runKernelWorkspaceScan(root);
  return scan.unifiedGraph;
}

function reasonsOf(loaded: unknown) {
  return ((loaded as { cacheReasons?: string[] }).cacheReasons ?? []).join("\n");
}

function failSyncReadsOf(suffix: string) {
  const original = fs.readFileSync.bind(fs);
  return vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
    if (typeof file === "string" && file.replace(/\\/g, "/").endsWith(suffix)) {
      throw Object.assign(new Error(`simulated EACCES: ${suffix}`), { code: "EACCES" });
    }
    return (original as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync);
}

function editSources(root: string) {
  fs.writeFileSync(path.join(root, "src", "refunds.ts"), REFUNDS);
  fs.writeFileSync(path.join(root, "src", "invoice.ts"), INVOICE_WITH_REFUNDS);
  fs.rmSync(path.join(root, "src", "util", "dates.ts"));
  fs.renameSync(path.join(root, "src", "util", "strings.ts"), path.join(root, "src", "util", "text.ts"));
}

async function quiet<T>(run: () => Promise<T>) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    return await run();
  } finally {
    log.mockRestore();
  }
}

const CONTEXT_GOAL = "Explain how refundTotal adjusts invoice totals";
/** General intent with a neutral goal: no requested coverage diagnostics. */
function contextArgs(root: string) {
  return ["--workspace", root, "--goal", CONTEXT_GOAL, "--intent", "general", "--budget", "12000", "--json"];
}

describe("unchanged, complete caches stay reusable", () => {
  it("export- and update-created caches hit without scanning; mtime-only changes still hit; --refresh rescans without writes", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const before = artifacts(root);

    const hit = await loadWorkspaceUnifiedGraph(root);
    expect(hit.fromCache).toBe(true);
    expect(scanSpy).not.toHaveBeenCalled();
    expect(dependsOn(hit.graph)).toContain("src/invoice.ts->src/a/pricing.ts");

    const future = new Date(Date.now() + 3_600_000);
    for (const rel of Object.keys(FIXTURE)) fs.utimesSync(path.join(root, rel), future, future);
    const touched = await loadWorkspaceUnifiedGraph(root);
    expect(touched.fromCache).toBe(true);
    expect(scanSpy).not.toHaveBeenCalled();

    const refreshed = await loadWorkspaceUnifiedGraph(root, { refresh: true });
    expect(refreshed.fromCache).toBe(false);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(artifacts(root)).toEqual(before);

    // An update-created manifest (full rebuild after a config change) is reusable once written.
    fs.writeFileSync(path.join(root, ALIASES), aliasesText("b"));
    const updated = await quiet(() => runGraphUpdateCli(["--workspace", root, "--json"]));
    expect(updated.mode).toBe("full");
    scanSpy.mockClear();
    const afterUpdate = await loadWorkspaceUnifiedGraph(root);
    expect(afterUpdate.fromCache).toBe(true);
    expect(scanSpy).not.toHaveBeenCalled();
    expect(dependsOn(afterUpdate.graph)).toContain("src/invoice.ts->src/b/pricing.ts");
  });
});

describe("changed inputs never serve the stale cache", () => {
  it("source-only edits (import, new symbol, addition, deletion, rename) miss and return the fresh graph", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const before = artifacts(root);
    editSources(root);

    const loaded = await loadWorkspaceUnifiedGraph(root);
    expect(loaded.fromCache).toBe(false);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(dependsOn(loaded.graph)).toContain("src/invoice.ts->src/refunds.ts");
    expect(loaded.graph.nodes.some((node) => /invoiceRefund/.test(node.label))).toBe(true);
    const paths = nodePaths(loaded.graph);
    expect(paths.has("src/refunds.ts")).toBe(true);
    expect(paths.has("src/util/text.ts")).toBe(true);
    expect(paths.has("src/util/dates.ts")).toBe(false);
    expect(paths.has("src/util/strings.ts")).toBe(false);
    expect(loaded.graph.edges.every((edge) => loaded.graph.nodes.some((n) => n.id === edge.sourceNodeId)
      && loaded.graph.nodes.some((n) => n.id === edge.targetNodeId))).toBe(true);
    expect(reasonsOf(loaded)).toMatch(/changed|added|deleted/i);
    expect(normalizedGraph(loaded.graph)).toEqual(normalizedGraph(await freshScan(root)));
    expect(artifacts(root)).toEqual(before);
  });

  it("a config-only alias retarget in a non-marker extends target misses and moves invoice from A to B", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const before = artifacts(root);
    fs.writeFileSync(path.join(root, ALIASES), aliasesText("b"));

    const loaded = await loadWorkspaceUnifiedGraph(root);
    expect(loaded.fromCache).toBe(false);
    expect(dependsOn(loaded.graph)).toContain("src/invoice.ts->src/b/pricing.ts");
    expect(dependsOn(loaded.graph)).not.toContain("src/invoice.ts->src/a/pricing.ts");
    expect(reasonsOf(loaded)).toContain(ALIASES);
    expect(normalizedGraph(loaded.graph)).toEqual(normalizedGraph(await freshScan(root)));
    expect(artifacts(root)).toEqual(before);
  });

  it("a changed applicable ignore file with unchanged policy options does not return newly excluded files", async () => {
    const root = makeWorkspace();
    fs.writeFileSync(path.join(root, ".oagignore"), "coverage/\n");
    await exportFull(root);
    const control = await loadWorkspaceUnifiedGraph(root);
    expect(control.fromCache).toBe(true);
    expect([...nodePaths(control.graph)].some((p) => p.startsWith("src/util/"))).toBe(true);

    fs.writeFileSync(path.join(root, ".oagignore"), "coverage/\nsrc/util/\n");
    const loaded = await loadWorkspaceUnifiedGraph(root);
    expect(loaded.fromCache).toBe(false);
    expect([...nodePaths(loaded.graph)].some((p) => p.startsWith("src/util/"))).toBe(false);
    expect(reasonsOf(loaded)).toMatch(/ignore/i);
  });

  it("propagates a scan failure instead of falling back to the stale graph", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    editSources(root);
    scanFault.next = new Error("simulated scan failure");
    await expect(loadWorkspaceUnifiedGraph(root)).rejects.toThrow(/simulated scan failure/);
    expect(scanFault.next).toBeUndefined(); // the loader really attempted the scan
  });
});

describe("actual consumers see the current graph", () => {
  it("graph:context reuses an unchanged cache, then reflects a source edit with fromCache false; the report stays stale", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const before = artifacts(root);

    const control = await quiet(() => runGraphContextCli(contextArgs(root))) as unknown as Record<string, any>;
    expect(control.fromCache).toBe(true);
    expect(scanSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(control)).not.toContain("src/refunds.ts");

    editSources(root);
    const pack = await quiet(() => runGraphContextCli(contextArgs(root))) as unknown as Record<string, any>;
    expect(pack.fromCache).toBe(false);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(pack)).toContain("src/refunds.ts");
    expect(JSON.stringify(pack)).not.toContain("src/util/dates.ts");
    // An in-memory fresh graph never re-certifies the old report.
    expect(pack.graphFreshness.status).toBe("stale");
    expect(pack.graphFreshness.isStale).toBe(true);
    const freshness = await readHandoffFreshness(root, new Date(Date.now() + 60_000).toISOString());
    expect(freshness.status).toBe("stale");
    expect(artifacts(root)).toEqual(before);
  });

  it("reuses the graph for code intent, keeps hard coverage warnings, and scans only once after an edit", async () => {
    const root = makeWorkspace();
    fs.writeFileSync(path.join(root, ".oagignore"), "tests/\n");
    await exportFull(root);
    const before = artifacts(root);
    fingerprintSpy.mockClear();
    const args = [...contextArgs(root), "--intent", "code", "--budget", "40000"];

    const warm = await quiet(() => runGraphContextCli(args));
    expect(warm.fromCache).toBe(true);
    expect(warm.graphFreshness?.status).toBe("fresh");
    expect(scanSpy).not.toHaveBeenCalled();
    expect(fingerprintSpy).toHaveBeenCalledTimes(1);
    const coverage = warm.coverageWarnings?.filter((warning) => warning.code.startsWith("scan_policy_"));
    expect(coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "tests", severity: "hard", code: "scan_policy_oagignore" }),
    ]));

    editSources(root);
    const changed = await quiet(() => runGraphContextCli(args));
    expect(changed.fromCache).toBe(false);
    expect(changed.graphFreshness?.status).toBe("stale");
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(changed.coverageWarnings?.filter((warning) => warning.code.startsWith("scan_policy_"))).toEqual(coverage);
    expect(artifacts(root)).toEqual(before);
  });

  it("fingerprints separately when the report and saved graph use different policies", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    await runOfflineKernelGraphExport(root, {
      writeHtml: false, writeWiki: false, writeReport: false,
      scanPolicy: createDefaultScanPolicy({
        excludes: [{ pattern: "README.md", raw: "README.md", origin: "cli_exclude" }],
      }),
    });
    fingerprintSpy.mockClear();
    scanSpy.mockClear();

    const pack = await quiet(() => runGraphContextCli([...contextArgs(root), "--exclude", "README.md"]));
    expect(pack.fromCache).toBe(true);
    expect(pack.graphFreshness?.status).toBe("fresh");
    expect(scanSpy).not.toHaveBeenCalled();
    expect(fingerprintSpy).toHaveBeenCalledTimes(2);
  });

  it("graph:query returns the current relationships after config-only and source-only edits", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const before = artifacts(root);
    const query = (text: string) => quiet(() => runGraphQueryCli(["--workspace", root, "--budget", "200", "--json", text])) as Promise<Record<string, any>>;
    const edgePaths = (result: Record<string, any>) => {
      const byId = new Map((result.nodes as Array<{ id: string; path?: string }>).map((node) => [node.id, node.path]));
      return (result.edges as Array<{ kind: string; sourceNodeId: string; targetNodeId: string }>)
        .filter((edge) => edge.kind === "depends_on")
        .map((edge) => `${byId.get(edge.sourceNodeId)}->${byId.get(edge.targetNodeId)}`);
    };

    const control = await query("invoiceTotal");
    expect(control.fromCache).toBe(true);
    expect(edgePaths(control)).toContain("src/invoice.ts->src/a/pricing.ts");

    fs.writeFileSync(path.join(root, ALIASES), aliasesText("b"));
    const afterConfig = await query("invoiceTotal");
    expect(afterConfig.fromCache).toBe(false);
    expect(edgePaths(afterConfig)).toContain("src/invoice.ts->src/b/pricing.ts");
    expect(edgePaths(afterConfig)).not.toContain("src/invoice.ts->src/a/pricing.ts");

    editSources(root);
    const afterSource = await query("invoiceRefund");
    expect(afterSource.fromCache).toBe(false);
    expect((afterSource.nodes as Array<{ path?: string }>).some((node) => node.path === "src/refunds.ts")).toBe(true);
    expect(artifacts(root)).toEqual(before);
  });
});

describe("unknown or bad evidence cannot qualify as a cache hit", () => {
  const manifestFile = (root: string) => path.join(root, ".oag", "graph-manifest.json");
  const graphFile = (root: string) => path.join(root, ".oag", "graph.json");
  const editManifest = (root: string, edit: (manifest: Record<string, any>) => void) => {
    const manifest = JSON.parse(fs.readFileSync(manifestFile(root), "utf8"));
    edit(manifest);
    fs.writeFileSync(manifestFile(root), JSON.stringify(manifest, null, 2));
  };
  const cases: Array<[string, (root: string) => void, RegExp]> = [
    ["missing manifest", (root) => fs.rmSync(manifestFile(root)), /manifest/i],
    ["invalid manifest JSON", (root) => fs.writeFileSync(manifestFile(root), "{not json"), /manifest/i],
    ["malformed manifest shape", (root) => editManifest(root, (m) => { m.files = "not-a-list"; }), /manifest/i],
    ["legacy manifest without coverage", (root) => editManifest(root, (m) => { delete m.inputCoverage; }), /input coverage/i],
    ["tampered coverage", (root) => editManifest(root, (m) => { m.inputCoverage.complete = "yes"; }), /malformed|unsupported/i],
    ["manifest from another generation", (root) => editManifest(root, (m) => { m.generatedAt = "2000-01-01T00:00:00.000Z"; }), /manifest/i],
    ["manifest for another workspace", (root) => editManifest(root, (m) => { m.workspaceRoot = path.join(path.dirname(root), "elsewhere"); }), /manifest/i],
  ];
  for (const [label, arrange, reason] of cases) {
    it(`misses on ${label} and rescans without writing`, async () => {
      const root = makeWorkspace();
      await exportFull(root);
      arrange(root);
      const before = artifacts(root);
      const loaded = await loadWorkspaceUnifiedGraph(root);
      expect(loaded.fromCache).toBe(false);
      expect(scanSpy).toHaveBeenCalledTimes(1);
      expect(reasonsOf(loaded)).toMatch(reason);
      expect(dependsOn(loaded.graph)).toContain("src/invoice.ts->src/a/pricing.ts");
      expect(artifacts(root)).toEqual(before);
    });
  }

  it("misses on incomplete current coverage and on a cache built from incomplete coverage", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const fault = failSyncReadsOf(`/${ALIASES}`);
    const current = await loadWorkspaceUnifiedGraph(root);
    expect(current.fromCache).toBe(false);
    expect(reasonsOf(current)).toMatch(/incomplete/i);
    fault.mockRestore();

    const historical = makeWorkspace();
    const exportFault = failSyncReadsOf(`/${ALIASES}`);
    await exportFull(historical);
    exportFault.mockRestore();
    const cachedCoverage = JSON.parse(fs.readFileSync(manifestFile(historical), "utf8")).inputCoverage;
    expect(cachedCoverage.complete).toBe(false);
    const before = artifacts(historical);
    const loaded = await loadWorkspaceUnifiedGraph(historical);
    expect(loaded.fromCache).toBe(false);
    expect(reasonsOf(loaded)).toMatch(/incomplete/i);
    expect(artifacts(historical)).toEqual(before);
  });

  it("keeps clear failures for a wrong-root or unparseable graph.json (never stale success)", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const graph = JSON.parse(fs.readFileSync(graphFile(root), "utf8"));
    fs.writeFileSync(graphFile(root), JSON.stringify({ ...graph, workspaceRoot: path.join(path.dirname(root), "elsewhere") }));
    await expect(loadWorkspaceUnifiedGraph(root)).rejects.toThrow(/workspace root does not match/i);
    fs.writeFileSync(graphFile(root), "{not json");
    await expect(loadWorkspaceUnifiedGraph(root)).rejects.toThrow();
  });
});

describe("recovery is explicit", () => {
  it("repeated loads of a stale cache keep rescanning without upgrading it; an explicit export restores hits", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const before = artifacts(root);
    fs.writeFileSync(path.join(root, ALIASES), aliasesText("b"));
    for (let round = 0; round < 2; round += 1) {
      const loaded = await loadWorkspaceUnifiedGraph(root);
      expect(loaded.fromCache).toBe(false);
      expect(dependsOn(loaded.graph)).toContain("src/invoice.ts->src/b/pricing.ts");
    }
    expect(artifacts(root)).toEqual(before);

    await exportFull(root);
    const hit = await loadWorkspaceUnifiedGraph(root);
    expect(hit.fromCache).toBe(true);
    expect(scanSpy).not.toHaveBeenCalled();
    expect(dependsOn(hit.graph)).toContain("src/invoice.ts->src/b/pricing.ts");
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasIncremental, sourceIncremental, aliasKernel, sourceKernel] = await Promise.all([
      import("@openagentgraph/shared/graphIncremental"),
      import("../../../shared/src/graphIncremental.ts"),
      import("@openagentgraph/kernel/cli/graphWorkspace.js"),
      import("./graphWorkspace.js"),
    ]);
    expect(aliasIncremental.planGraphIncrementalUpdate).toBe(sourceIncremental.planGraphIncrementalUpdate);
    expect(aliasKernel.loadWorkspaceUnifiedGraph).toBe(sourceKernel.loadWorkspaceUnifiedGraph);
  });
});
