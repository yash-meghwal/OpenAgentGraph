/**
 * JS/TS update correctness guard and cache-generation invalidation.
 *
 * The partial rescan behind incremental updates does not reproduce JS/TS import resolution, so a JS/TS workspace is
 * always rebuilt with a full scan on change (a temporary capability restriction, not semantic incremental scanning).
 * Caches from the previous update-algorithm generation are rejected even when every input byte is unchanged.
 *
 * Real in-process scanning, export, update, query and context on owned disposable fixtures. The only interventions are
 * a guard that fails any subprocess other than read-only git discovery, and — explicitly labelled as TEST SETUP — the
 * synthetic seeding of an old-generation cache in the known lost-edge state (not a real historical execution).
 */
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { runGraphUpdateCli } from "./graphUpdate.js";
import { runGraphQueryCli } from "./graphQuery.js";
import { runGraphContextCli } from "./graphContext.js";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { loadWorkspaceUnifiedGraph, readHandoffFreshness } from "./graphWorkspace.js";
import { GRAPH_INCREMENTAL_TOOL_VERSION } from "../scanner/kernel/graphIncrementalScan.js";
import { SCAN_KERNEL_VERSION } from "../scanner/kernel/scanKernel.js";
import { SCANNER_REGISTRY_VERSION } from "../scanner/kernel/scannerRegistry.js";
import { IGNORE_ENGINE_VERSION } from "../scanner/kernel/ignoreEngine.js";

vi.setConfig({ testTimeout: 90_000 });

const subprocessLog = vi.hoisted(() => ({ launches: [] as string[] }));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const guard = <T extends (...args: never[]) => unknown>(name: string, fn: T) =>
    ((...args: unknown[]) => {
      const command = String(args[0] ?? "");
      subprocessLog.launches.push(`${name}:${command}`);
      const base = command.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
      if (base !== "git" && base !== "git.exe") {
        throw new Error(`Unexpected subprocess launch blocked by test guard: ${name} ${command}`);
      }
      return (fn as unknown as (...inner: unknown[]) => unknown)(...args);
    }) as unknown as T;
  const guarded = {
    spawn: guard("spawn", actual.spawn),
    spawnSync: guard("spawnSync", actual.spawnSync),
    execFile: guard("execFile", actual.execFile),
    execFileSync: guard("execFileSync", actual.execFileSync),
    exec: guard("exec", actual.exec),
    execSync: guard("execSync", actual.execSync),
    fork: guard("fork", actual.fork),
  };
  return { ...actual, ...guarded, default: { ...actual, ...guarded } };
});

const TSCONFIG = '{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true},"include":["src/**/*.ts","tests/**/*.ts"]}\n';
/** The eleven-input invoice fixture from updateReportFreshness.test.ts (verbatim). */
const INVOICES: Record<string, string> = {
  "package.json": '{"name":"oag-update-fixture","version":"0.0.0","private":true,"type":"module"}\n',
  "tsconfig.json": TSCONFIG,
  "README.md": "# Invoice service\n\nComputes invoice totals from pricing, tax and currency helpers.\n",
  "docs/notes.md": "# Notes\n\nRounding follows the currency helper.\n",
  "src/money.ts": "export function roundMoney(value: number): number {\n  return Math.round(value * 100) / 100;\n}\n",
  "src/tax.ts": "export function applyTax(value: number): number {\n  return value * 1.2;\n}\n",
  "src/discount.ts": "export function applyDiscount(value: number, rate: number): number {\n  return value * (1 - rate);\n}\n",
  "src/pricing.ts": 'import { applyDiscount } from "./discount.js";\nexport function price(value: number): number {\n  return applyDiscount(value, 0.1);\n}\n',
  "src/invoice.ts": 'import { price } from "./pricing.js";\nimport { applyTax } from "./tax.js";\nexport function invoiceTotal(value: number): number {\n  return applyTax(price(value));\n}\n',
  "src/report.ts": 'import { invoiceTotal } from "./invoice.js";\nimport { roundMoney } from "./money.js";\nexport function reportLine(value: number): string {\n  return String(roundMoney(invoiceTotal(value)));\n}\n',
  "tests/invoice.test.ts": 'import { invoiceTotal } from "../src/invoice.js";\nexport function testInvoiceTotal(): void {\n  if (invoiceTotal(10) <= 0) throw new Error("non-positive total");\n}\n',
};
const INVOICE_EDGES = ["src/invoice.ts->src/pricing.ts", "src/invoice.ts->src/tax.ts", "src/pricing.ts->src/discount.ts",
  "src/report.ts->src/invoice.ts", "src/report.ts->src/money.ts", "tests/invoice.test.ts->src/invoice.ts"];
/** Variant: report.ts also imports a module that does not exist yet (a real unresolved relative import). */
const REPORT_WITH_CURRENCY = 'import { invoiceTotal } from "./invoice.js";\nimport { roundMoney } from "./money.js";\nimport { currencySymbol } from "./currency.js";\nexport function reportLine(value: number): string {\n  return currencySymbol() + String(roundMoney(invoiceTotal(value)));\n}\n';
const CURRENCY = 'export function currencySymbol(): string {\n  return "EUR ";\n}\n';

const REPORT = "GRAPH_REPORT.md";
const BINDING = ".oag/handoff-freshness.json";
const ARTIFACTS = [REPORT, BINDING, ".oag/graph.html", ".oag/graph.json", ".oag/graph-manifest.json", ".oag/wiki/index.md"];
const GUARD_REASON = /semantic partial-update parity .*not implemented/i;
const PREFIX = "oag-update-guard-";
const owned: string[] = [];

function makeWorkspace(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  owned.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text, "utf8");
  }
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  const tmp = path.resolve(os.tmpdir());
  for (const root of owned.splice(0)) {
    const resolved = path.resolve(root);
    if (path.dirname(resolved) === tmp && path.basename(resolved).startsWith(PREFIX)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  expect(subprocessLog.launches.filter((entry) => !/:(?:.*[\\/])?git(?:\.exe)?$/i.test(entry))).toEqual([]);
});

const bytes = (root: string, rel: string) => fs.readFileSync(path.join(root, rel));
const json = (root: string, rel: string) => JSON.parse(bytes(root, rel).toString("utf8")) as Record<string, any>;
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function artifacts(root: string) {
  const out: Record<string, string | null> = {};
  for (const rel of ARTIFACTS) out[rel] = fs.existsSync(path.join(root, rel)) ? sha256(bytes(root, rel)) : null;
  return out;
}

async function quietly<T>(run: () => Promise<T>) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    return await run();
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
}

const runUpdate = (argv: string[]) => quietly(async () => (await runGraphUpdateCli(argv)) as unknown as Record<string, any>);
const runQuery = (argv: string[]) => quietly(async () => (await runGraphQueryCli(argv)) as unknown as Record<string, any>);
const runContext = (argv: string[]) => quietly(async () => (await runGraphContextCli(argv)) as unknown as Record<string, any>);
const freshness = async (root: string) =>
  (await readHandoffFreshness(root, new Date(Date.now() + 60_000).toISOString())) as unknown as Record<string, any>;

function fileEdges(graph: { nodes: Array<Record<string, any>>; edges: Array<Record<string, any>> }) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const out = new Set<string>();
  for (const edge of graph.edges) {
    const source = byId.get(edge.sourceNodeId);
    const target = byId.get(edge.targetNodeId);
    if (edge.kind === "depends_on" && source && target && ["code_file", "test"].includes(source.kind) && ["code_file", "test"].includes(target.kind)) {
      out.add(`${source.path}->${target.path}`);
    }
  }
  return [...out].sort();
}

/** Provenance-carrying relationship records (endpoint paths, kind, provenance, resolution), not totals. */
function fileEdgeRecords(graph: { nodes: Array<Record<string, any>>; edges: Array<Record<string, any>> }) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  return graph.edges
    .filter((edge) => edge.kind === "depends_on" && byId.get(edge.sourceNodeId)?.kind === "code_file" && byId.get(edge.targetNodeId))
    .map((edge) => `${byId.get(edge.sourceNodeId)!.path}->${byId.get(edge.targetNodeId)!.path}|${edge.provenance}|${edge.metadata?.scannerResolution ?? ""}`)
    .sort();
}

function fileMetadata(graph: { nodes: Array<Record<string, any>> }, rel: string) {
  const node = graph.nodes.find((entry) => ["code_file", "test"].includes(entry.kind) && entry.path === rel);
  const meta = node?.metadata ?? {};
  return { imports: meta.scannerImportCount, unresolved: meta.scannerUnresolvedDependencyCount, preview: meta.scannerUnresolvedDependencies };
}

/**
 * Graph comparison for update vs a same-root fresh export written with the SAME presentation (no --redact-root on
 * either side). Excluded as nondeterministic: `generatedAt` and `export.exportedAt`. `diagnostics` is compared
 * separately and reported, not gated. Nodes, edges (ids, endpoints, kinds, provenance, metadata) are never normalized.
 */
function comparable(graph: Record<string, any>) {
  const exportMeta = { ...(graph.export ?? {}) };
  delete exportMeta.exportedAt;
  return {
    schemaVersion: graph.schemaVersion, workspaceRoot: graph.workspaceRoot, activeScannerIds: graph.activeScannerIds,
    nodes: [...graph.nodes].sort((a, b) => String(a.id).localeCompare(String(b.id))),
    edges: [...graph.edges].sort((a, b) => String(a.id).localeCompare(String(b.id))),
    export: exportMeta,
  };
}

describe("JS/TS guard: relationships and dependency metadata stay current (graph semantics, not just freshness)", () => {
  it("an added file that resolves an unresolved relative import is rebuilt in full; edges, import counts and unresolved zero are current and equal a same-presentation fresh export", async () => {
    const root = makeWorkspace({ ...INVOICES, "src/report.ts": REPORT_WITH_CURRENCY });
    await runOfflineKernelGraphExport(root);
    const before = json(root, ".oag/graph.json");
    expect(fileEdges(before as never)).toEqual(INVOICE_EDGES);
    expect(fileMetadata(before as never, "src/report.ts")).toMatchObject({ imports: 3, unresolved: 1 });
    expect(String(fileMetadata(before as never, "src/report.ts").preview)).toContain("./currency.js");
    expect(fileMetadata(before as never, "src/invoice.ts")).toMatchObject({ imports: 2, unresolved: 0 });

    fs.writeFileSync(path.join(root, "src", "currency.ts"), CURRENCY);
    const payload = await runUpdate(["--workspace", root, "--json"]);
    expect(payload.status).toBe("graph_update_complete");
    expect(payload.mode).toBe("full");
    expect(payload.reasons.some((reason: string) => GUARD_REASON.test(reason))).toBe(true);
    expect(payload.added).toEqual(["src/currency.ts"]);
    expect(payload.changed).toEqual([]);
    expect(payload.deleted).toEqual([]);

    const updated = json(root, ".oag/graph.json");
    expect(fileEdges(updated as never)).toEqual([...INVOICE_EDGES, "src/report.ts->src/currency.ts"].sort());
    expect(fileMetadata(updated as never, "src/report.ts")).toMatchObject({ imports: 3, unresolved: 0 });
    expect(fileMetadata(updated as never, "src/report.ts").preview ?? "").not.toContain("./currency.js");
    expect(fileMetadata(updated as never, "src/invoice.ts")).toMatchObject({ imports: 2, unresolved: 0 });
    expect(fileMetadata(updated as never, "src/currency.ts").imports).toBeUndefined();

    const pack = await runContext(["--workspace", root, "--goal", "Explain how reportLine formats invoice totals", "--intent", "general", "--json"]);
    expect(pack.fromCache).toBe(true);
    expect(pack.dependencyEvidence).toMatchObject({ status: "no_unresolved_recorded", unresolvedOccurrenceCount: 0, filesWithUnresolved: 0,
      filesWithRecordedZero: 4, filesWithUnknownResult: 0 });

    const updateEdgeRecords = fileEdgeRecords(updated as never);
    await runOfflineKernelGraphExport(root); // same presentation as update: no root redaction
    const fresh = json(root, ".oag/graph.json");
    expect(fileEdgeRecords(fresh as never)).toEqual(updateEdgeRecords);
    expect(comparable(updated)).toEqual(comparable(fresh));
  });
});

describe("previous update-algorithm cache generations are invalidated", () => {
  // The update-algorithm revision is part of the tool version; the previous generation used exactly this formula.
  const PREVIOUS_GENERATION = `${SCAN_KERNEL_VERSION}+${SCANNER_REGISTRY_VERSION}+${IGNORE_ENGINE_VERSION}`;

  it("TEST SETUP seeds an old-generation cache in the known lost-edge state; reads reject it without writing, update rebuilds, then the repaired cache is reused", async () => {
    expect(GRAPH_INCREMENTAL_TOOL_VERSION).not.toBe(PREVIOUS_GENERATION);
    const root = makeWorkspace(INVOICES);
    await runOfflineKernelGraphExport(root, { redactRoot: true });

    // --- TEST SETUP (synthetic, not a historical run): damage relationships as the old updater did and stamp the
    //     previous generation on the manifest and the report binding. Input files are left byte-identical.
    const graph = json(root, ".oag/graph.json");
    const byId = new Map((graph.nodes as Array<Record<string, any>>).map((node) => [node.id, node]));
    graph.edges = (graph.edges as Array<Record<string, any>>).filter((edge) => !(edge.kind === "depends_on"
      && ["code_file", "test"].includes(byId.get(edge.sourceNodeId)?.kind) && ["code_file", "test"].includes(byId.get(edge.targetNodeId)?.kind)));
    fs.writeFileSync(path.join(root, ".oag", "graph.json"), `${JSON.stringify(graph, null, 2)}\n`);
    const manifest = json(root, ".oag/graph-manifest.json");
    fs.writeFileSync(path.join(root, ".oag", "graph-manifest.json"), `${JSON.stringify({ ...manifest, incrementalToolVersion: PREVIOUS_GENERATION }, null, 2)}\n`);
    const binding = json(root, BINDING);
    fs.writeFileSync(path.join(root, BINDING), `${JSON.stringify({ ...binding, incrementalToolVersion: PREVIOUS_GENERATION }, null, 2)}\n`);
    expect(fileEdges(json(root, ".oag/graph.json") as never)).toEqual([]);
    const seeded = artifacts(root);
    // --- end of TEST SETUP

    // A previously bound report is not fresh merely because its bytes still match.
    expect(json(root, BINDING).reportSha256).toBe(sha256(bytes(root, REPORT)));
    const oldReport = await freshness(root);
    expect(oldReport.status).not.toBe("fresh");
    expect(oldReport.isStale).toBe(true);

    // Read-only consumers reject the old generation, return current relationships, and write nothing.
    const loaded = await loadWorkspaceUnifiedGraph(root);
    expect(loaded.fromCache).toBe(false);
    expect(fileEdges(loaded.graph as never)).toEqual(INVOICE_EDGES);
    const query = await runQuery(["--workspace", root, "--json", "invoice"]);
    expect(query.fromCache).toBe(false);
    const queryNodes = new Map((query.nodes as Array<Record<string, any>>).map((node) => [node.id, node]));
    expect((query.edges as Array<Record<string, any>>).some((edge) => edge.kind === "depends_on"
      && queryNodes.get(edge.sourceNodeId)?.path === "src/invoice.ts" && queryNodes.get(edge.targetNodeId)?.path === "src/pricing.ts")).toBe(true);
    const pack = await runContext(["--workspace", root, "--goal", "Explain how invoiceTotal applies pricing and tax", "--intent", "general", "--json"]);
    expect(pack.fromCache).toBe(false);
    expect(artifacts(root)).toEqual(seeded);

    // Dry-run writes nothing.
    const dry = await runUpdate(["--workspace", root, "--dry-run", "--json"]);
    expect(dry.mode).toBe("full");
    expect(dry.writtenPaths).toEqual([]);
    expect(artifacts(root)).toEqual(seeded);

    // Explicit update rebuilds (never noop on the old generation) and writes the current generation.
    const rebuilt = await runUpdate(["--workspace", root, "--json"]);
    expect(rebuilt.status).toBe("graph_update_complete");
    expect(rebuilt.mode).toBe("full");
    expect(rebuilt.reasons.some((reason: string) => /tool version changed/i.test(reason))).toBe(true);
    expect(fileEdges(json(root, ".oag/graph.json") as never)).toEqual(INVOICE_EDGES);
    expect(json(root, ".oag/graph-manifest.json").incrementalToolVersion).toBe(GRAPH_INCREMENTAL_TOOL_VERSION);

    // The repaired current-generation cache is reused, and the next update is a noop with no writes.
    const repaired = artifacts(root);
    const reused = await loadWorkspaceUnifiedGraph(root);
    expect(reused.fromCache).toBe(true);
    expect(fileEdges(reused.graph as never)).toEqual(INVOICE_EDGES);
    const noop = await runUpdate(["--workspace", root, "--json"]);
    expect(noop.status).toBe("graph_update_noop");
    expect(noop.writtenPaths).toEqual([]);
    expect(artifacts(root)).toEqual(repaired);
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
