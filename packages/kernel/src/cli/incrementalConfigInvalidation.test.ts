/**
 * graph:update must not reuse cached relationships when the TypeScript configuration inputs behind
 * them changed, appeared, disappeared, or cannot be verified.
 *
 * Real in-process scan/export/update on owned disposable fixtures. Git is replaced only at the
 * existing subprocess boundary (always "unavailable"); unreadable-file cases fail one named path at
 * the existing fs boundary. The planner and scanner are never mocked.
 */
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { GraphIncrementalManifest, UnifiedCodeGraph } from "@openagentgraph/shared";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { runGraphUpdateCli, seedGraphWorkspaceForUpdate } from "./graphUpdate.js";
import { tryLoadCachedGraphManifest, tryLoadCachedWorkspaceGraph } from "./graphWorkspace.js";
import { writeGraphArtifacts } from "./graphArtifactsWrite.js";
import { runGraphWorkspaceUpdate } from "../scanner/kernel/graphIncrementalScan.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { collectWorkspaceFileFingerprints } from "../scanner/kernel/graphFingerprints.js";

vi.setConfig({ testTimeout: 90_000 });

const guard = vi.hoisted(() => ({ blocked: [] as string[], gitCalls: 0 }));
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

const ALIASES = "config/aliases.json";
const STRICT = "config/base/strict.json";
const aliasesText = (target: "a" | "b") =>
  `{"extends":"./base/strict.json","compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","paths":{"@lib/*":["../src/${target}/*"]}}}\n`;
const FIXTURE: Record<string, string> = {
  "package.json": '{"name":"oag-incremental-config-fixture","version":"0.0.0","private":true,"type":"module"}\n',
  "tsconfig.json": '{"extends":"./config/aliases.json","include":["src/**/*.ts","tests/**/*.ts"]}\n',
  [ALIASES]: aliasesText("a"),
  [STRICT]: '{"compilerOptions":{"strict":true}}\n',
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

const PREFIX = "oag-incr-config-";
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

async function loadCache(root: string) {
  const cachedGraph = await tryLoadCachedWorkspaceGraph(root);
  const manifest = await tryLoadCachedGraphManifest(root);
  expect(cachedGraph, "cached graph.json").toBeDefined();
  expect(manifest, "cached graph-manifest.json").toBeDefined();
  return { cachedGraph: cachedGraph!, manifest: manifest! };
}

async function update(root: string, override?: (manifest: Record<string, any>) => void) {
  const { cachedGraph, manifest } = await loadCache(root);
  const editable = JSON.parse(JSON.stringify(manifest)) as Record<string, any>;
  override?.(editable);
  return runGraphWorkspaceUpdate(root, { cachedGraph, manifest: editable as unknown as GraphIncrementalManifest });
}

async function persist(root: string, result: Awaited<ReturnType<typeof runGraphWorkspaceUpdate>>) {
  await writeGraphArtifacts(root, result.graph, {
    writeJson: true, writeWiki: false, writeHtml: false, writeReport: false,
    manifest: result.manifest, kernelProfile: result.kernelProfile,
  });
}

function coverageOf(manifest: unknown) {
  return (manifest as Record<string, any>).inputCoverage as Record<string, any> | undefined;
}

function dependsOn(graph: UnifiedCodeGraph) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  return graph.edges
    .filter((edge) => edge.kind === "depends_on")
    .map((edge) => `${byId.get(edge.sourceNodeId)?.path}->${byId.get(edge.targetNodeId)?.path}`)
    .sort();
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

/** Nodes and edges with only genuinely volatile timestamps removed; endpoints, kinds, provenance and metadata kept. */
function normalizedGraph(graph: UnifiedCodeGraph) {
  return {
    nodes: [...graph.nodes].sort((l, r) => l.id.localeCompare(r.id)).map(stripVolatile),
    edges: [...graph.edges].sort((l, r) => l.id.localeCompare(r.id)).map(stripVolatile),
  };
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

describe("configuration-only changes invalidate cached relationships", () => {
  it("retargeting a paths alias in a non-marker extends target forces a full rescan equal to a fresh scan", async () => {
    const root = makeWorkspace();
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const before = await loadCache(root);
    expect(dependsOn(before.cachedGraph)).toContain("src/invoice.ts->src/a/pricing.ts");

    fs.writeFileSync(path.join(root, ALIASES), aliasesText("b"));
    // Why the file-only planner missed it: no ordinary indexed file changed, but the consumed config did.
    const evidence = await collectWorkspaceFileFingerprints(root);
    expect(evidence.files.map((file) => file.path)).not.toContain(ALIASES);
    expect(evidence.files.map((file) => [file.path, file.contentHash])).toEqual(
      before.manifest.files.map((file) => [file.path, file.contentHash])
    );
    expect(evidence.configInputs.find((record) => record.path === ALIASES)?.contentHash)
      .toBe(createHash("sha256").update(aliasesText("b")).digest("hex"));

    const result = await update(root);
    expect(result.plan.mode).toBe("full");
    expect(result.plan.reasons.join("\n")).toMatch(/configuration input/i);
    expect(result.plan.reasons.join("\n")).toContain(ALIASES);
    expect(dependsOn(result.graph)).toContain("src/invoice.ts->src/b/pricing.ts");
    expect(dependsOn(result.graph)).not.toContain("src/invoice.ts->src/a/pricing.ts");

    const fresh = await runKernelWorkspaceScan(root);
    expect(normalizedGraph(result.graph)).toEqual(normalizedGraph(fresh.unifiedGraph));

    await persist(root, result);
    const again = await update(root);
    expect(again.plan.mode).toBe("noop");
    expect(coverageOf(again.manifest)?.complete).toBe(true);
  });

  it("keeps same-byte (mtime-only) configuration inputs reusable", async () => {
    const root = makeWorkspace();
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const future = new Date(Date.now() + 3_600_000);
    for (const rel of ["tsconfig.json", ALIASES, STRICT]) fs.utimesSync(path.join(root, rel), future, future);
    const result = await update(root);
    expect(result.plan.mode).toBe("noop");
    expect(coverageOf(result.manifest)?.complete).toBe(true);
    expect((coverageOf(result.manifest)?.configInputs as Array<{ path: string }>).map((r) => r.path))
      .toEqual(expect.arrayContaining(["tsconfig.json", ALIASES, STRICT]));
  });

  const inputSetChanges: Array<[string, (root: string) => void]> = [
    ["a deleted transitive extends target", (root) => fs.rmSync(path.join(root, STRICT))],
    ["a formerly absent probe becoming present", (root) => {
      // tsconfig extends "./config/common" (no extension): TypeScript probes it, then falls back to common.json.
      fs.writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"./config/common","include":["src/**/*.ts","tests/**/*.ts"]}\n');
    }],
  ];
  for (const [label, arrange] of inputSetChanges) {
    it(`treats ${label} as a configuration change`, async () => {
      const root = makeWorkspace();
      if (label.includes("probe")) {
        arrange(root);
        fs.writeFileSync(path.join(root, "config", "common.json"), aliasesText("a"));
        await runOfflineKernelGraphExport(root, { redactRoot: true });
        const probed = coverageOf((await loadCache(root)).manifest)?.configInputs as Array<{ path: string; exists: boolean }>;
        expect(probed).toEqual(expect.arrayContaining([{ path: "config/common", exists: false }]));
        fs.writeFileSync(path.join(root, "config", "common"), aliasesText("b"));
      } else {
        await runOfflineKernelGraphExport(root, { redactRoot: true });
        arrange(root);
      }
      const result = await update(root);
      expect(result.plan.mode).toBe("full");
      expect(result.plan.reasons.join("\n")).toMatch(/configuration input/i);
      const fresh = await runKernelWorkspaceScan(root);
      expect(normalizedGraph(result.graph)).toEqual(normalizedGraph(fresh.unifiedGraph));
    });
  }
});

describe("missing, malformed or incomplete coverage never qualifies for reuse", () => {
  it("rejects legacy manifests without coverage and malformed coverage records", async () => {
    const root = makeWorkspace();
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const legacy = await update(root, (manifest) => { delete manifest.inputCoverage; });
    expect(legacy.plan.mode).toBe("full");
    expect(legacy.plan.reasons.join("\n")).toMatch(/input coverage/i);

    const tamperings: Array<(coverage: Record<string, any>) => void> = [
      (coverage) => { coverage.digest = "0".repeat(64); },
      (coverage) => { coverage.schemaVersion = "oag.input-coverage/999"; },
      (coverage) => { coverage.complete = "yes"; },
      (coverage) => { coverage.configInputs = [{ path: ALIASES, exists: "maybe" }]; },
    ];
    for (const tamper of tamperings) {
      const result = await update(root, (manifest) => {
        manifest.inputCoverage = { ...(manifest.inputCoverage ?? {}) };
        tamper(manifest.inputCoverage);
      });
      expect(result.plan.mode).toBe("full");
      expect(result.plan.reasons.join("\n")).toMatch(/malformed|unsupported|input coverage/i);
    }
    expect((await update(root)).plan.mode).toBe("noop");
  });

  it("does not certify incomplete current or historical coverage, and recovers once complete", async () => {
    const root = makeWorkspace();
    await runOfflineKernelGraphExport(root, { redactRoot: true });

    const fault = failSyncReadsOf(`/${ALIASES}`);
    const incomplete = await update(root);
    expect(incomplete.plan.mode).toBe("full");
    expect(incomplete.plan.reasons.join("\n")).toMatch(/incomplete/i);
    expect(coverageOf(incomplete.manifest)?.complete).toBe(false);
    expect(incomplete.graph.diagnostics.join("\n")).toMatch(/input coverage.*incomplete/i);
    await persist(root, incomplete);
    const stillIncomplete = await update(root);
    expect(stillIncomplete.plan.mode).toBe("full");
    fault.mockRestore();

    // Readable again, but the cached graph came from incomplete evidence: rebuild, never reuse.
    const historical = await update(root);
    expect(historical.plan.mode).toBe("full");
    expect(historical.plan.reasons.join("\n")).toMatch(/incomplete/i);
    expect(coverageOf(historical.manifest)?.complete).toBe(true);
    await persist(root, historical);
    expect((await update(root)).plan.mode).toBe("noop");
  });
});

describe("every manifest producer carries the evidence", () => {
  it("export, seed and update-created manifests round-trip through graph-manifest.json and allow noop", async () => {
    const exported = makeWorkspace();
    await runOfflineKernelGraphExport(exported, { redactRoot: true });
    const exportedCoverage = coverageOf(JSON.parse(fs.readFileSync(path.join(exported, ".oag", "graph-manifest.json"), "utf8")));
    expect(exportedCoverage?.complete).toBe(true);
    expect((exportedCoverage?.configInputs as Array<{ path: string }>).map((r) => r.path)).toContain(ALIASES);
    expect((await update(exported)).plan.mode).toBe("noop");

    const seeded = makeWorkspace();
    const seed = await seedGraphWorkspaceForUpdate(seeded);
    expect(coverageOf(seed.manifest)?.complete).toBe(true);
    expect(coverageOf((await loadCache(seeded)).manifest)).toEqual(coverageOf(seed.manifest));
    expect((await update(seeded)).plan.mode).toBe("noop");

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    fs.writeFileSync(path.join(seeded, ALIASES), aliasesText("b"));
    const cliFull = await runGraphUpdateCli(["--workspace", seeded, "--json"]);
    expect(cliFull.mode).toBe("full");
    const written = coverageOf(JSON.parse(fs.readFileSync(path.join(seeded, ".oag", "graph-manifest.json"), "utf8")));
    expect((written?.configInputs as Array<{ path: string; contentHash?: string }>).find((r) => r.path === ALIASES)?.contentHash)
      .toBe(createHash("sha256").update(aliasesText("b")).digest("hex"));
    const cliNoop = await runGraphUpdateCli(["--workspace", seeded, "--json"]);
    expect(cliNoop.mode).toBe("noop");
  });

  it("dry-run writes nothing, and an ordinary TS source edit takes the JS/TS full-scan guard with coverage kept", async () => {
    const root = makeWorkspace();
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const artifacts = [".oag/graph.json", ".oag/graph-manifest.json", "GRAPH_REPORT.md", ".oag/handoff-freshness.json"];
    const hashes = () => artifacts.map((rel) => createHash("sha256").update(fs.readFileSync(path.join(root, rel))).digest("hex"));
    const beforeHashes = hashes();

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    fs.writeFileSync(path.join(root, ALIASES), aliasesText("b"));
    const dry = await runGraphUpdateCli(["--workspace", root, "--dry-run", "--json"]);
    expect(dry.mode).toBe("full");
    expect(dry.writtenPaths).toEqual([]);
    expect(hashes()).toEqual(beforeHashes);
    fs.writeFileSync(path.join(root, ALIASES), aliasesText("a"));

    fs.appendFileSync(path.join(root, "src", "util", "strings.ts"), "// trailing note\n");
    const edited = await update(root);
    // Contract change: JS/TS workspaces never take the partial rescan (it cannot rebuild import resolution).
    expect(edited.plan.mode).toBe("full");
    expect(edited.plan.reasons.some((reason) => /semantic partial-update parity .*not implemented/i.test(reason))).toBe(true);
    expect(edited.plan.changed).toEqual(["src/util/strings.ts"]);
    expect(coverageOf(edited.manifest)?.complete).toBe(true);
    expect(dependsOn(edited.graph)).toContain("src/invoice.ts->src/a/pricing.ts");
    expect(normalizedGraph(edited.graph)).toEqual(normalizedGraph((await runKernelWorkspaceScan(root)).unifiedGraph));
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasIncremental, sourceIncremental, aliasKernel, sourceKernel] = await Promise.all([
      import("@openagentgraph/shared/graphIncremental"),
      import("../../../shared/src/graphIncremental.ts"),
      import("@openagentgraph/kernel/scanner/kernel/graphIncrementalScan.js"),
      import("../scanner/kernel/graphIncrementalScan.js"),
    ]);
    expect(aliasIncremental.planGraphIncrementalUpdate).toBe(sourceIncremental.planGraphIncrementalUpdate);
    expect(aliasKernel.runGraphWorkspaceUpdate).toBe(sourceKernel.runGraphWorkspaceUpdate);
  });
});
