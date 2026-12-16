/**
 * Generated-report ingestion and content-based handoff freshness.
 *
 * Integration regression on the six-file invoice fixture from the core runtime smoke:
 * real TypeScript scanning, artifact writing, and context generation run in-process.
 * Graph contents, ranking, freshness, and fingerprints are never mocked; only narrow
 * I/O failure seams and disallowed subprocess launches are intercepted.
 */
import { createHash } from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { runGraphContextCli } from "./graphContext.js";
import { loadWorkspaceUnifiedGraph, readHandoffFreshness } from "./graphWorkspace.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { collectWorkspaceFileFingerprints } from "../scanner/kernel/graphFingerprints.js";
import { createDefaultScanPolicy } from "../scanPolicy.js";

vi.setConfig({ testTimeout: 90_000 });

// Fail (rather than fake) any subprocess other than read-only git discovery.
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

/** Exact inputs of the core runtime smoke fixture (UTF-8, LF), with their sealed SHA-256. */
const FIXTURE: Record<string, { text: string; sha256: string }> = {
  "package.json": {
    text: '{"name":"oag-runtime-smoke-fixture","version":"0.0.0","private":true,"type":"module"}\n',
    sha256: "C7122E54E0A2EF423D26998E92AEC647296BCC45FCA0FA7FBB65BA1B55391F76",
  },
  "tsconfig.json": {
    text: '{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true},"include":["src/**/*.ts","tests/**/*.ts"]}\n',
    sha256: "3EF9CD12CD3E21A38CF117A68D37A4FEAE9DF2354AD364734ADED484DFB8C60F",
  },
  "README.md": {
    text: "# Invoice fixture\n\nA tiny TypeScript invoice calculation project.\n",
    sha256: "F5BC86CD59C2678E4BF982ABD6CF4BD41CF8E2261397C158659F3217B909B52B",
  },
  "src/pricing.ts": {
    text: "export function discountedTotal(subtotal: number, discountRate: number): number {\n  return subtotal * (1 - discountRate);\n}\n",
    sha256: "17F9C4F3123DA26D05DCAE241496FB6F78CCF8283A21B0E8EBA3B17F61E3188C",
  },
  "src/invoice.ts": {
    text: 'import { discountedTotal } from "./pricing.js";\nexport function invoiceTotal(subtotal: number): number {\n  return discountedTotal(subtotal, 0.1);\n}\n',
    sha256: "297856BB6E2ED23850666A49ECC75C507327BD14C4059BF32B274611D2D42BF9",
  },
  "tests/pricing.test.ts": {
    text: 'import { discountedTotal } from "../src/pricing.js";\nexport function testDiscountedTotal(): void {\n  if (discountedTotal(100, 0.1) !== 90) throw new Error("wrong discounted total");\n}\n',
    sha256: "AFF44CF70046B5D5AADAAADAB3A0DB61FE71A83F48D8667F360FE4858D7D1F48",
  },
};

const GOAL = "Change discountedTotal used by invoiceTotal and identify its relevant test";
const REPORT = "GRAPH_REPORT.md";
const BINDING = path.join(".oag", "handoff-freshness.json");
const ownedRoots: string[] = [];

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oag-report-fresh-"));
  ownedRoots.push(root);
  for (const [rel, entry] of Object.entries(FIXTURE)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.text, "utf8");
    const digest = createHash("sha256").update(fs.readFileSync(target)).digest("hex").toUpperCase();
    expect(digest, `fixture ${rel} matches the sealed smoke input`).toBe(entry.sha256);
  }
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  const tmp = path.resolve(os.tmpdir());
  for (const root of ownedRoots.splice(0)) {
    const resolved = path.resolve(root);
    // Remove only this suite's own validated temp workspaces.
    if (path.dirname(resolved) === tmp && path.basename(resolved).startsWith("oag-report-fresh-")) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  const unexpected = subprocessLog.launches.filter((entry) => !/:(?:.*[\\/])?git(?:\.exe)?$/i.test(entry));
  expect(unexpected).toEqual([]);
});

async function exportFull(root: string) {
  return runOfflineKernelGraphExport(root, { redactRoot: true });
}

async function exportJsonOnly(root: string) {
  return runOfflineKernelGraphExport(root, { writeJson: true, writeHtml: false, writeWiki: false, writeReport: false });
}

async function runContext(root: string) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const pack = await runGraphContextCli([
    "--workspace", root, "--goal", GOAL, "--intent", "code", "--mode", "code",
    "--budget", "12000", "--include-verification", "--redact-root", "--json",
  ]);
  vi.mocked(console.log).mockRestore();
  return pack as unknown as Record<string, any>;
}

/** Freshness as seen after a later scan (timestamp deliberately newer than the report). */
async function freshness(root: string) {
  return (await readHandoffFreshness(root, new Date(Date.now() + 60_000).toISOString())) as unknown as Record<string, any>;
}

function docPaths(pack: Record<string, any>) {
  return (pack.relevantDocs as Array<{ path: string }>).map((doc) => doc.path);
}

describe("generated report is not ingested and unchanged handoffs stay fresh", () => {
  it("export -> context does not promote GRAPH_REPORT.md and reports the unchanged handoff as fresh", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    expect(fs.existsSync(path.join(root, REPORT))).toBe(true);

    const pack = await runContext(root);
    expect(docPaths(pack).filter((p) => p === REPORT)).toEqual([]);
    expect((pack.likelyEntrypoints as string[]).filter((p) => p.includes(REPORT))).toEqual([]);
    expect(pack.taskVerification.docsToCheck).not.toContain(REPORT);
    expect(pack.graphFreshness.isStale).toBe(false);
    expect(pack.graphFreshness.status).toBe("fresh");
    expect((pack.risks as string[]).filter((risk) => /stale/i.test(risk))).toEqual([]);
  });

  it("retains pricing/invoice/test nodes and references across repeated context and rescans", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    for (let round = 0; round < 2; round += 1) {
      const pack = await runContext(root);
      const readFirst = (pack.readFirstNodes as Array<{ path?: string }>).map((node) => node.path);
      expect(readFirst).toEqual(expect.arrayContaining(["src/pricing.ts", "src/invoice.ts"]));
      // The bounded pack can retain the test in verification without duplicating it in read-first.
      expect(pack.taskVerification.likelyTests).toContain("tests/pricing.test.ts");
      expect(pack.graphFreshness.status).toBe("fresh");
    }
    const scan = await runKernelWorkspaceScan(root);
    const graph = scan.unifiedGraph;
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    expect(graph.nodes.some((node) => node.path === REPORT)).toBe(false);
    const files = graph.nodes.filter((node) => node.kind === "code_file").map((node) => node.path).sort();
    expect(files).toEqual(["src/invoice.ts", "src/pricing.ts", "tests/pricing.test.ts"]);
    const deps = graph.edges
      .filter((edge) => edge.kind === "depends_on")
      .map((edge) => `${byId.get(edge.sourceNodeId)?.path}->${byId.get(edge.targetNodeId)?.path}`)
      .sort();
    expect(deps).toEqual(["src/invoice.ts->src/pricing.ts", "tests/pricing.test.ts->src/pricing.ts"]);
    const refs = graph.edges
      .filter((edge) => edge.kind === "references")
      .map((edge) => `${byId.get(edge.sourceNodeId)?.label}->${byId.get(edge.targetNodeId)?.label}`);
    expect(refs).toEqual(expect.arrayContaining([
      "invoiceTotal (function)->discountedTotal (function)",
      "testDiscountedTotal (function)->discountedTotal (function)",
    ]));
    const reloaded = await loadWorkspaceUnifiedGraph(root, { refresh: true });
    expect(reloaded.graph.nodes.some((node) => node.path === REPORT)).toBe(false);
    const after = await freshness(root);
    expect(after.isStale).toBe(false);
    expect(after.status).toBe("fresh");
  });

  it("keeps README and nested user docs, excludes root report and .oag, and honors explicit include consistently", async () => {
    const root = makeWorkspace();
    fs.mkdirSync(path.join(root, "docs", "archive"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "guide.md"), "# Guide\n\nPricing notes.\n");
    fs.writeFileSync(path.join(root, "docs", "archive", REPORT), "# Archived user report\n\nHand-written.\n");
    fs.writeFileSync(path.join(root, REPORT), "# OpenAgentGraph Handoff\n\n## Useful commands\n");
    fs.mkdirSync(path.join(root, ".oag"), { recursive: true });
    fs.writeFileSync(path.join(root, ".oag", "notes.md"), "# Generated notes\n");

    const scanned = (await runKernelWorkspaceScan(root)).unifiedGraph.nodes.map((node) => node.path);
    expect(scanned).toEqual(expect.arrayContaining(["README.md", "docs/guide.md", "docs/archive/GRAPH_REPORT.md"]));
    expect(scanned).not.toContain(REPORT);
    expect(scanned.some((p) => p?.startsWith(".oag"))).toBe(false);
    const fingerprinted = (await collectWorkspaceFileFingerprints(root)).files.map((file) => file.path);
    expect(fingerprinted).toEqual(expect.arrayContaining(["README.md", "docs/guide.md", "docs/archive/GRAPH_REPORT.md"]));
    expect(fingerprinted).not.toContain(REPORT);
    expect(fingerprinted.some((p) => p.startsWith(".oag"))).toBe(false);

    const includeReport = createDefaultScanPolicy({
      includes: [{ pattern: REPORT, raw: REPORT, origin: "cli_include" }],
    });
    const scannedIncluded = (await runKernelWorkspaceScan(root, { scanPolicy: includeReport })).unifiedGraph.nodes.map((node) => node.path);
    const fingerprintedIncluded = (await collectWorkspaceFileFingerprints(root, { scanPolicy: includeReport })).files.map((file) => file.path);
    expect(scannedIncluded).toContain(REPORT);
    expect(fingerprintedIncluded).toContain(REPORT);
  });
});

describe("content-based handoff freshness", () => {
  const edits: Array<[string, (root: string) => void]> = [
    ["content edit", (root) => fs.appendFileSync(path.join(root, "src", "pricing.ts"), "export const rounding = 2;\n")],
    ["same-size edit with restored mtime", (root) => {
      const file = path.join(root, "src", "pricing.ts");
      const before = fs.statSync(file);
      const text = fs.readFileSync(file, "utf8").replace("(1 - discountRate)", "(1 + discountRate)");
      fs.writeFileSync(file, text);
      expect(fs.statSync(file).size).toBe(before.size);
      fs.utimesSync(file, before.atime, before.mtime);
    }],
    ["comment-only body edit (topology unchanged)", (root) => {
      const file = path.join(root, "src", "invoice.ts");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("  return discountedTotal", "  // apply the standard rate\n  return discountedTotal"));
    }],
    ["addition", (root) => fs.writeFileSync(path.join(root, "src", "tax.ts"), "export const taxRate = 0.2;\n")],
    ["deletion", (root) => fs.rmSync(path.join(root, "tests", "pricing.test.ts"))],
    ["rename", (root) => fs.renameSync(path.join(root, "src", "invoice.ts"), path.join(root, "src", "invoices.ts"))],
    ["config change (tsconfig)", (root) => fs.writeFileSync(path.join(root, "tsconfig.json"), FIXTURE["tsconfig.json"]!.text.replace("\"strict\":true", "\"strict\":false"))],
    ["material ignore-policy change (.oagignore)", (root) => fs.writeFileSync(path.join(root, ".oagignore"), "tests/\n")],
  ];

  for (const [label, mutate] of edits) {
    it(`detects ${label}`, async () => {
      const root = makeWorkspace();
      await exportFull(root);
      expect((await freshness(root)).status).toBe("fresh");
      mutate(root);
      const result = await freshness(root);
      expect(result.isStale).toBe(true);
      expect(result.status).toBe("stale");
      expect(result.basis).toBe("content");
    });
  }

  it("treats touch-only changes and query-only requested coverage as unchanged content", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const future = new Date(Date.now() + 3_600_000);
    for (const rel of Object.keys(FIXTURE)) fs.utimesSync(path.join(root, rel), future, future);
    const touched = await freshness(root);
    expect(touched.isStale).toBe(false);
    expect(touched.status).toBe("fresh");
    const pack = await runContext(root); // --intent code adds requestedCoverage to the scan policy
    expect(pack.graphFreshness.status).toBe("fresh");
  });

  it("never claims proven freshness from missing, corrupt, legacy, or mismatched evidence", async () => {
    const cases: Array<[string, (root: string) => void, string]> = [
      ["missing binding (legacy report)", (root) => fs.rmSync(path.join(root, BINDING)), "unverified"],
      ["corrupt binding", (root) => fs.writeFileSync(path.join(root, BINDING), "{not json"), "unverified"],
      ["unknown binding schema", (root) => {
        const binding = JSON.parse(fs.readFileSync(path.join(root, BINDING), "utf8"));
        fs.writeFileSync(path.join(root, BINDING), JSON.stringify({ ...binding, schemaVersion: "legacy-0" }));
      }, "unverified"],
      ["changed report bytes", (root) => fs.appendFileSync(path.join(root, REPORT), "\nEdited by hand.\n"), "unverified"],
      ["missing report", (root) => fs.rmSync(path.join(root, REPORT)), "missing"],
    ];
    for (const [label, mutate, expected] of cases) {
      const root = makeWorkspace();
      await exportFull(root);
      expect(fs.existsSync(path.join(root, BINDING)), `${label}: binding written by export`).toBe(true);
      mutate(root);
      const result = await freshness(root);
      expect(result.isStale, label).toBe(true);
      expect(result.status, label).toBe(expected);
    }
  });

  it("treats an incomplete fingerprint inventory (simulated read failure) as unverified", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const original = fsp.readFile.bind(fsp);
    vi.spyOn(fsp, "readFile").mockImplementation(((file: fs.PathLike | fsp.FileHandle, ...rest: unknown[]) => {
      if (typeof file === "string" && file.replace(/\\/g, "/").endsWith("src/pricing.ts")) {
        return Promise.reject(Object.assign(new Error("simulated EACCES"), { code: "EACCES" }));
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fsp.readFile);
    const inventory = (await collectWorkspaceFileFingerprints(root)) as unknown as Record<string, any>;
    expect(inventory.complete).toBe(false);
    expect(inventory.unreadablePaths).toContain("src/pricing.ts");
    const result = await freshness(root);
    expect(result.isStale).toBe(true);
    expect(result.status).toBe("unverified");
  });

  it("does not let a JSON-only export certify an older report; a full export restores freshness", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    fs.appendFileSync(path.join(root, "src", "pricing.ts"), "export const minimumTotal = 0;\n");
    await exportJsonOnly(root);
    expect(fs.existsSync(path.join(root, ".oag", "graph-manifest.json"))).toBe(true);
    const afterJsonOnly = await freshness(root);
    expect(afterJsonOnly.isStale).toBe(true);
    expect(afterJsonOnly.status).toBe("stale");
    await exportFull(root);
    const afterFull = await freshness(root);
    expect(afterFull.isStale).toBe(false);
    expect(afterFull.status).toBe("fresh");
  });
});

describe("legacy cached graphs", () => {
  it("does not reuse a cache from an older scanner/ignore version that contains generated report nodes", async () => {
    const root = makeWorkspace();
    await exportFull(root);
    const control = await loadWorkspaceUnifiedGraph(root);
    expect(control.fromCache).toBe(true);
    expect(control.graph.nodes.some((node) => node.path === REPORT)).toBe(false);

    const graphFile = path.join(root, ".oag", "graph.json");
    const manifestFile = path.join(root, ".oag", "graph-manifest.json");
    const graph = JSON.parse(fs.readFileSync(graphFile, "utf8"));
    graph.nodes.push({ id: "legacy:doc:graph-report", kind: "doc_file", label: REPORT, path: REPORT });
    fs.writeFileSync(graphFile, JSON.stringify(graph, null, 2));
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, incrementalToolVersion: "legacy-before-generated-report-exclusion" }, null, 2));

    const loaded = await loadWorkspaceUnifiedGraph(root);
    expect(loaded.fromCache).toBe(false);
    expect(loaded.graph.nodes.some((node) => node.path === REPORT)).toBe(false);
    expect(fs.existsSync(graphFile)).toBe(true); // user cache is not deleted
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasShared, sourceShared, aliasIncremental, sourceIncremental, aliasKernel, sourceKernel] = await Promise.all([
      import("@openagentgraph/shared"),
      import("../../../shared/src/index.ts"),
      import("@openagentgraph/shared/graphIncremental"),
      import("../../../shared/src/graphIncremental.ts"),
      import("@openagentgraph/kernel/cli/graphWorkspace.js"),
      import("./graphWorkspace.js"),
    ]);
    expect(aliasShared.evaluateHandoffFreshness).toBe(sourceShared.evaluateHandoffFreshness);
    expect(aliasIncremental.planGraphIncrementalUpdate).toBe(sourceIncremental.planGraphIncrementalUpdate);
    expect(aliasKernel.readHandoffFreshness).toBe(sourceKernel.readHandoffFreshness);
  });
});
