/**
 * Scanner-recorded unresolved dependencies must reach graph:context (JSON and Markdown) through the
 * real scanner -> UnifiedCodeGraph -> context path, from both a fresh in-memory scan and a genuine
 * unchanged cache, without inventing edges or exactness.
 *
 * Real in-process scan/export/context on owned disposable TypeScript fixtures. Git is replaced at the
 * existing subprocess boundary (always "unavailable"); every other subprocess launch is blocked.
 * Expected relationships are derived from the fixture TEXT below, independently of the scanner.
 */
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { UnifiedCodeGraph } from "@openagentgraph/shared";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { runGraphContextCli } from "./graphContext.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";

vi.setConfig({ testTimeout: 90_000 });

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

/** Working alias (@core/*), a re-export, a billing <-> ledger cycle, a repeated missing relative import, a
 * comma-containing missing relative import, and one bare package import. */
const FIXTURE: Record<string, string> = {
  "package.json": '{"name":"oag-unresolved-fixture","version":"0.0.0","private":true,"type":"module"}\n',
  "tsconfig.json": '{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true,"paths":{"@core/*":["./src/core/*"]}},"include":["src/**/*.ts"]}\n',
  "README.md": "# Billing fixture\n\nBilling totals with a ledger.\n",
  "src/core/rates.ts": "export const TAX_RATE = 0.2;\n",
  "src/core/index.ts": 'export { TAX_RATE } from "./rates.js";\n',
  "src/billing.ts": [
    'import { TAX_RATE } from "@core/index.js";',
    'import { formatLedger } from "./ledger.js";',
    'import { legacyAdjust } from "./legacy/adjust.js";',
    'import "./legacy/side,effect.js";',
    'import { z } from "zod";',
    'export { legacyAdjust as legacyAdjustAlias } from "./legacy/adjust.js";',
    "export function billingTotal(amount: number): string {",
    "  return formatLedger(amount * (1 + TAX_RATE) + legacyAdjust(amount)) + String(z);",
    "}",
    "",
  ].join("\n"),
  "src/ledger.ts": [
    'import { billingTotal } from "./billing.js";',
    "export function formatLedger(value: number): string {",
    "  return value.toFixed(2);",
    "}",
    "export function ledgerCheck(): string {",
    "  return billingTotal(1);",
    "}",
    "",
  ].join("\n"),
};
/** Resolved-only control: the same project without the two missing relative references. */
const CONTROL_BILLING = FIXTURE["src/billing.ts"]!
  .split("\n")
  .filter((line) => !line.includes("./legacy/"))
  .join("\n")
  .replace(" + legacyAdjust(amount)", "");

/** Independent oracle: classify every module specifier in the fixture text (not via the scanner). */
function textOracle(files: Record<string, string>) {
  const tsconfig = JSON.parse(files["tsconfig.json"]!) as { compilerOptions: { paths: Record<string, string[]> } };
  const aliases = Object.entries(tsconfig.compilerOptions.paths).map(([pattern, [target]]) => ({
    prefix: pattern.replace("*", ""), target: target!.replace("*", "").replace(/^\.\//, ""),
  }));
  const edges = new Set<string>();
  const unresolved = new Map<string, { occurrences: number; distinct: Set<string> }>();
  const external = new Set<string>();
  for (const [source, text] of Object.entries(files)) {
    if (!source.endsWith(".ts")) continue;
    for (const match of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\sfrom\s+)?"([^"]+)"/g)) {
      const specifier = match[1]!;
      const alias = aliases.find((entry) => specifier.startsWith(entry.prefix));
      let target: string | undefined;
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        target = path.posix.normalize(path.posix.join(path.posix.dirname(source), specifier)).replace(/\.js$/, ".ts");
      } else if (alias) {
        target = (alias.target + specifier.slice(alias.prefix.length)).replace(/\.js$/, ".ts");
      } else {
        external.add(specifier);
        continue;
      }
      if (files[target] !== undefined) {
        edges.add(`${source}->${target}`);
      } else {
        const entry = unresolved.get(source) ?? { occurrences: 0, distinct: new Set<string>() };
        entry.occurrences += 1;
        entry.distinct.add(specifier);
        unresolved.set(source, entry);
      }
    }
  }
  return { edges: [...edges].sort(), unresolved, external };
}

const PREFIX = "oag-unresolved-ctx-";
const owned: string[] = [];

function makeWorkspace(files: Record<string, string> = FIXTURE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  owned.push(root);
  for (const [rel, text] of Object.entries(files)) {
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

/** File-to-file dependency edges (directory/community aggregates between `src` and `src/core` are excluded). */
function dependsOn(graph: UnifiedCodeGraph) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const isFile = (id: string) => byId.get(id)?.kind === "code_file";
  return graph.edges
    .filter((edge) => edge.kind === "depends_on" && isFile(edge.sourceNodeId) && isFile(edge.targetNodeId))
    .map((edge) => ({
      pair: `${byId.get(edge.sourceNodeId)?.path}->${byId.get(edge.targetNodeId)?.path}`,
      provenance: edge.provenance,
      resolution: edge.metadata?.scannerResolution,
    }));
}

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

const GOAL = "Explain how billingTotal formats ledger amounts";

async function context(root: string, extra: string[] = [], json = true) {
  const logs: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((value?: unknown) => { logs.push(String(value)); });
  try {
    const payload = await runGraphContextCli([
      "--workspace", root, "--goal", GOAL, "--intent", "general", "--budget", "12000", ...extra, ...(json ? ["--json"] : []),
    ]) as unknown as Record<string, any>;
    return { payload, output: logs.join("\n") };
  } finally {
    spy.mockRestore();
  }
}

describe("scanner -> graph conversion keeps recorded dependency facts", () => {
  it("records the unresolved relative references, keeps resolved alias/re-export/cycle provenance, and invents no edge", async () => {
    const oracle = textOracle(FIXTURE);
    expect(oracle.edges).toEqual([
      "src/billing.ts->src/core/index.ts",
      "src/billing.ts->src/ledger.ts",
      "src/core/index.ts->src/core/rates.ts",
      "src/ledger.ts->src/billing.ts",
    ]);
    expect(oracle.unresolved.get("src/billing.ts")?.occurrences).toBe(3);
    expect([...oracle.unresolved.get("src/billing.ts")!.distinct].sort()).toEqual(["./legacy/adjust.js", "./legacy/side,effect.js"]);
    expect([...oracle.external]).toEqual(["zod"]);

    const root = makeWorkspace();
    const graph = (await runKernelWorkspaceScan(root)).unifiedGraph;
    const edges = dependsOn(graph);
    expect(edges.map((edge) => edge.pair).sort()).toEqual(oracle.edges);
    expect(edges.every((edge) => edge.provenance === "extracted")).toBe(true);
    expect(edges.find((edge) => edge.pair === "src/billing.ts->src/core/index.ts")?.resolution).toBe("semantic");
    expect(graph.nodes.some((node) => node.path?.startsWith("src/legacy"))).toBe(false);

    const billing = graph.nodes.filter((node) => node.kind === "code_file" && node.path === "src/billing.ts");
    expect(billing).toHaveLength(1);
    expect(billing[0]!.metadata?.scannerUnresolvedDependencyCount).toBe(3);
    const preview = String(billing[0]!.metadata?.scannerUnresolvedDependencies);
    for (const specifier of oracle.unresolved.get("src/billing.ts")!.distinct) expect(preview).toContain(specifier);
    expect(preview).not.toContain("zod");
    const ledger = graph.nodes.find((node) => node.kind === "code_file" && node.path === "src/ledger.ts");
    expect(ledger?.metadata?.scannerUnresolvedDependencyCount ?? 0).toBe(0);
  });
});

describe("graph:context exposes the recorded uncertainty", () => {
  it("shows the same evidence from a fresh in-memory scan and a genuine unchanged cache, in JSON and Markdown, without writing", async () => {
    const root = makeWorkspace();
    const fresh = await context(root);
    expect(fresh.payload.fromCache).toBe(false);
    expect(fs.existsSync(path.join(root, ".oag"))).toBe(false); // the read path created nothing
    const ev = fresh.payload.dependencyEvidence;
    expect(ev?.scope).toBe("indexed_graph");
    expect(ev?.status).toBe("unresolved_recorded");
    expect(ev?.unresolvedOccurrenceCount).toBe(3);
    expect(ev?.files).toEqual([{
      path: "src/billing.ts",
      unresolvedOccurrences: 3,
      specifierPreview: expect.stringContaining("./legacy/adjust.js"),
    }]);
    expect(ev.files[0].specifierPreview).toContain("./legacy/side,effect.js");
    expect(JSON.stringify(ev)).not.toContain("zod");
    expect(fresh.payload.status).toBe("graph_context_ready");
    expect(fresh.payload.coverageWarnings?.some((w: { code: string }) => w.code === "unresolved_dependencies_recorded")).toBe(true);

    const markdownFresh = (await context(root, [], false)).output;
    expect(markdownFresh).toContain("## Dependency resolution evidence");
    expect(markdownFresh).toContain("src/billing.ts");
    expect(markdownFresh).toMatch(/3 unresolved/);
    expect(markdownFresh).not.toContain("No active risks flagged.");

    await runOfflineKernelGraphExport(root, { redactRoot: true }); // explicit setup, not part of the read-only claim
    const before = artifacts(root);
    const cached = await context(root);
    expect(cached.payload.fromCache).toBe(true);
    expect(cached.payload.dependencyEvidence).toEqual(ev);
    const markdownCached = (await context(root, [], false)).output;
    expect(markdownCached).toContain("src/billing.ts");
    expect(markdownCached).toMatch(/3 unresolved/);
    expect(artifacts(root)).toEqual(before);
  });

  it("keeps redacted output free of the workspace root", async () => {
    const root = makeWorkspace();
    const { payload } = await context(root, ["--redact-root"]);
    const markdown = (await context(root, ["--redact-root"], false)).output;
    const needles = [root, root.replace(/\\/g, "/"), root.replace(/\\/g, "\\\\")];
    for (const needle of needles) {
      expect(JSON.stringify(payload.dependencyEvidence)).not.toContain(needle);
      expect(markdown.split("## Dependency resolution evidence")[1] ?? "").not.toContain(needle);
    }
    expect(payload.dependencyEvidence.status).toBe("unresolved_recorded");
  });

  it("does not fabricate unresolved counts for a resolved-only project with a bare package import", async () => {
    const control = { ...FIXTURE, "src/billing.ts": CONTROL_BILLING };
    const oracle = textOracle(control);
    expect(oracle.unresolved.size).toBe(0);
    expect([...oracle.external]).toEqual(["zod"]);
    const root = makeWorkspace(control);
    const { payload } = await context(root);
    expect(payload.dependencyEvidence.status).toBe("no_unresolved_recorded");
    expect(payload.dependencyEvidence.unresolvedOccurrenceCount).toBe(0);
    expect(payload.dependencyEvidence.files).toEqual([]);
    expect(payload.coverageWarnings?.some((w: { code: string }) => w.code === "unresolved_dependencies_recorded") ?? false).toBe(false);
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasShared, sourceShared, aliasKernel, sourceKernel] = await Promise.all([
      import("@openagentgraph/shared"),
      import("../../../shared/src/index.ts"),
      import("@openagentgraph/kernel/scanner/kernel/unifiedGraph.js"),
      import("../scanner/kernel/unifiedGraph.js"),
    ]);
    expect(aliasShared.buildGraphAgentContextPack).toBe(sourceShared.buildGraphAgentContextPack);
    expect(aliasKernel.buildUnifiedCodeGraph).toBe(sourceKernel.buildUnifiedCodeGraph);
  });
});
