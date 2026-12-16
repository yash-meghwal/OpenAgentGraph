/**
 * graph:update --report freshness: a successful non-noop update must bind the rewritten report to the input evidence
 * the update captured BEFORE it scanned (files, ignore rules, configuration inputs, coverage) and to the scan policy it
 * actually used, so a later content-based freshness check reports it fresh; incomplete or late-changed evidence must
 * never produce fresh; dry-run, noop and updates without --report write nothing they did not write before.
 * "Fresh" here means the report matches the captured inputs; graph relationship correctness is asserted separately.
 *
 * Real in-process TypeScript scanning, incremental planning, artifact writing and freshness evaluation on owned
 * disposable fixtures. Nothing is mocked except: a pass-through wrapper on the fingerprint collector that can apply one
 * controlled file change right after a capture (it never alters the captured result), a one-shot read failure seam,
 * and a guard that fails any subprocess other than read-only git discovery.
 */
import { createHash } from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { runGraphUpdateCli } from "./graphUpdate.js";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { readHandoffFreshness } from "./graphWorkspace.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { parseScanPolicyFromArgv } from "../scanPolicy.js";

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

// Pass-through: returns the real result unchanged. When armed, it records a deep copy of the next capture and then
// applies one controlled workspace change, i.e. a change that happens after the evidence was captured.
const capture = vi.hoisted(() => ({ afterNextCapture: undefined as undefined | ((root: string) => void), captured: [] as unknown[] }));
vi.mock("../scanner/kernel/graphFingerprints.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../scanner/kernel/graphFingerprints.js")>();
  return {
    ...actual,
    collectWorkspaceFileFingerprints: async (...args: Parameters<typeof actual.collectWorkspaceFileFingerprints>) => {
      const result = await actual.collectWorkspaceFileFingerprints(...args);
      const hook = capture.afterNextCapture;
      if (hook) {
        capture.afterNextCapture = undefined;
        capture.captured.push(structuredClone(result));
        hook(String(args[0]));
      }
      return result;
    },
  };
});

const TSCONFIG = '{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true},"include":["src/**/*.ts","tests/**/*.ts"]}\n';

/** The accepted seven-file billing fixture (kernel contextBudget.test.ts FIXTURE, verbatim). */
const BILLING: Record<string, string> = {
  "package.json": '{"name":"oag-budget-fixture","version":"0.0.0","private":true,"type":"module"}\n',
  "tsconfig.json": TSCONFIG,
  "README.md": "# Billing fixture\n\nLedger totals — ünïcödé 𝄞 \"quoted\" notes.\n",
  "src/ledger.ts": "export function formatLedger(value: number): string {\n  return value.toFixed(2);\n}\n",
  "src/billing.ts": 'import { formatLedger } from "./ledger.js";\nimport { adjust } from "./legacy/adjust.js";\nimport { z } from "zod";\nexport function billingTotal(amount: number): string {\n  return formatLedger(adjust(amount)) + String(z);\n}\n',
  "src/util/unknown.ts": "export const unknownValue = 1;\n",
  "tests/billing.test.ts": 'import { billingTotal } from "../src/billing.js";\nexport function testBillingTotal(): void {\n  if (billingTotal(1) === "") throw new Error("empty");\n}\n',
};

/** Eleven meaningful inputs, so a one-file edit (1/11 = 9%) stays under the planner's 15% incremental limit. */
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
const INVOICE_EDITED = 'import { price } from "./pricing.js";\nimport { roundMoney } from "./money.js";\nexport function invoiceTotal(value: number): number {\n  return roundMoney(price(value));\n}\n';
const INVOICE_EDGES_BEFORE = ["src/invoice.ts->src/pricing.ts", "src/invoice.ts->src/tax.ts", "src/pricing.ts->src/discount.ts",
  "src/report.ts->src/invoice.ts", "src/report.ts->src/money.ts", "tests/invoice.test.ts->src/invoice.ts"];
const INVOICE_EDGES_AFTER = ["src/invoice.ts->src/money.ts", "src/invoice.ts->src/pricing.ts", "src/pricing.ts->src/discount.ts",
  "src/report.ts->src/invoice.ts", "src/report.ts->src/money.ts", "tests/invoice.test.ts->src/invoice.ts"];

const REPORT = "GRAPH_REPORT.md";
const BINDING = ".oag/handoff-freshness.json";
const HTML = ".oag/graph.html";
const ARTIFACTS = [REPORT, BINDING, HTML, ".oag/graph.json", ".oag/graph-manifest.json", ".oag/wiki/index.md"];
const PREFIX = "oag-update-fresh-";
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
  capture.afterNextCapture = undefined;
  capture.captured.length = 0;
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

async function runUpdate(argv: string[]) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    return (await runGraphUpdateCli(argv)) as unknown as Record<string, any>;
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
}

/** Content-based freshness as a later reader sees it (timestamps deliberately irrelevant). */
async function freshness(root: string) {
  return (await readHandoffFreshness(root, new Date(Date.now() + 60_000).toISOString())) as unknown as Record<string, any>;
}

function fileEdges(graph: { nodes: Array<Record<string, any>>; edges: Array<Record<string, any>> }) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const fileKinds = new Set(["code_file", "test"]);
  const out = new Set<string>();
  for (const edge of graph.edges) {
    const source = byId.get(edge.sourceNodeId);
    const target = byId.get(edge.targetNodeId);
    if (edge.kind === "depends_on" && source && target && fileKinds.has(source.kind) && fileKinds.has(target.kind)) {
      out.add(`${source.path}->${target.path}`);
    }
  }
  return [...out].sort();
}

/** The bound report is exactly the bytes on disk. */
function expectReportBound(root: string) {
  const binding = json(root, BINDING);
  const report = bytes(root, REPORT);
  expect(binding.reportSha256).toBe(sha256(report));
  expect(binding.reportBytes).toBe(report.length);
  return binding;
}

describe("graph:update --report binds the rewritten report to the update's own pre-scan evidence", () => {
  it("full fallback (prescribed seven-file mutation): relationships change, the binding is rewritten, report input-freshness is fresh", async () => {
    const root = makeWorkspace(BILLING);
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const before = artifacts(root);
    fs.mkdirSync(path.join(root, "src", "legacy"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "legacy", "adjust.ts"), "export function adjust(amount: number): number {\n  return amount;\n}\n");
    fs.writeFileSync(path.join(root, "src", "ledgerFormat.ts"), BILLING["src/ledger.ts"]);
    fs.rmSync(path.join(root, "src", "ledger.ts"));
    fs.writeFileSync(path.join(root, "src", "billing.ts"), BILLING["src/billing.ts"].replace('from "./ledger.js"', 'from "./ledgerFormat.js"'));

    const payload = await runUpdate(["--workspace", root, "--report", "--json"]);
    expect(payload.status).toBe("graph_update_complete");
    expect(payload.mode).toBe("full");
    expect(payload.reasons.some((reason: string) => /^Changed file ratio \d+% exceeds incremental limit 15%\.$/.test(reason))).toBe(true);
    expect(fileEdges(json(root, ".oag/graph.json") as never)).toEqual([
      "src/billing.ts->src/ledgerFormat.ts", "src/billing.ts->src/legacy/adjust.ts", "tests/billing.test.ts->src/billing.ts"]);
    expect((json(root, ".oag/graph.json").nodes as Array<{ path?: string }>).some((node) => node.path === "src/ledger.ts")).toBe(false);

    const after = artifacts(root);
    expect(after[REPORT]).not.toBe(before[REPORT]);
    expect(after[HTML]).toBe(before[HTML]); // update never regenerates HTML
    expect(after[BINDING]).not.toBe(before[BINDING]);
    const binding = expectReportBound(root);
    expect(binding.materialScanPolicy.ignoreSources).toEqual(["gitignore", "oagignore"]);
    const result = await freshness(root);
    expect(result.status).toBe("fresh");
    expect(result.isStale).toBe(false);
  });

  it("eleven-input JS/TS workspace, one-file edit: the JS/TS guard rescans in full (not incremental); relationships are current and equal a full scan; report input-freshness is fresh", async () => {
    // Contract change (JS/TS guard): this exact fixture previously planned `incremental` and lost all six file edges.
    const root = makeWorkspace(INVOICES);
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    expect(fileEdges(json(root, ".oag/graph.json") as never)).toEqual(INVOICE_EDGES_BEFORE);
    const before = artifacts(root);
    fs.writeFileSync(path.join(root, "src", "invoice.ts"), INVOICE_EDITED);

    const payload = await runUpdate(["--workspace", root, "--report", "--json"]);
    expect(payload.status).toBe("graph_update_complete");
    expect(payload.mode).toBe("full");
    expect(payload.reasons.some((reason: string) => /semantic partial-update parity .*not implemented/i.test(reason))).toBe(true);
    expect(payload.changed).toEqual(["src/invoice.ts"]);
    expect(payload.added).toEqual([]);
    expect(payload.deleted).toEqual([]);
    const updated = fileEdges(json(root, ".oag/graph.json") as never);
    expect(updated).toEqual(INVOICE_EDGES_AFTER);
    expect(updated).toContain("src/pricing.ts->src/discount.ts"); // untouched relationship retained
    expect(updated).not.toContain("src/invoice.ts->src/tax.ts"); // removed import gone
    expect(updated).toContain("src/invoice.ts->src/money.ts"); // new import present
    expect(updated).toEqual(fileEdges((await runKernelWorkspaceScan(root)).unifiedGraph as never));

    const after = artifacts(root);
    expect(after[HTML]).toBe(before[HTML]);
    expect(after[BINDING]).not.toBe(before[BINDING]);
    expectReportBound(root);
    const result = await freshness(root);
    expect(result.status).toBe("fresh");
    expect(result.isStale).toBe(false);
  });

  it("binds the non-default scan policy the update used; the freshness check applies that policy, not the defaults", async () => {
    const root = makeWorkspace(INVOICES);
    const excludeDocs = parseScanPolicyFromArgv(["--exclude", "docs/**"]);
    expect(excludeDocs.errors).toEqual([]);
    await runOfflineKernelGraphExport(root, { redactRoot: true, scanPolicy: excludeDocs.policy });
    fs.appendFileSync(path.join(root, "src", "money.ts"), "export const cent = 0.01;\n");

    const payload = await runUpdate(["--workspace", root, "--exclude", "docs/**", "--report", "--json"]);
    expect(payload.status).toBe("graph_update_complete");
    expect(payload.mode).not.toBe("noop");
    const binding = expectReportBound(root);
    expect((binding.materialScanPolicy.excludes as Array<{ pattern: string }>).map((entry) => entry.pattern)).toContain("docs/**");
    const includedInputs = Object.keys(INVOICES).filter((rel) => !rel.startsWith("docs/")).length;
    expect(binding.inputFileCount).toBe(includedInputs);
    expect((json(root, ".oag/graph-manifest.json").files as Array<{ path: string }>).map((file) => file.path)).not.toContain("docs/notes.md");
    expect((await freshness(root)).status).toBe("fresh");

    // An input excluded by the bound policy does not affect freshness; an included input does.
    fs.appendFileSync(path.join(root, "docs", "notes.md"), "\nTwo decimal places.\n");
    expect((await freshness(root)).status).toBe("fresh");
    fs.appendFileSync(path.join(root, "src", "tax.ts"), "export const standardRate = 1.2;\n");
    const changed = await freshness(root);
    expect(changed.status).toBe("stale");
    expect(changed.isStale).toBe(true);
  });

  it("incomplete input evidence (one unreadable input at capture) never yields a fresh binding", async () => {
    const root = makeWorkspace(INVOICES);
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const bindingBefore = bytes(root, BINDING);
    fs.writeFileSync(path.join(root, "src", "invoice.ts"), INVOICE_EDITED);
    const original = fsp.readFile.bind(fsp);
    let failures = 0;
    vi.spyOn(fsp, "readFile").mockImplementation(((file: fs.PathLike | fsp.FileHandle, ...rest: unknown[]) => {
      // Narrow I/O seam: the first read of src/tax.ts (the update's pre-scan capture) fails; later reads succeed.
      if (failures === 0 && typeof file === "string" && file.replace(/\\/g, "/").endsWith("src/tax.ts")) {
        failures += 1;
        return Promise.reject(Object.assign(new Error("simulated EACCES"), { code: "EACCES" }));
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fsp.readFile);
    const payload = await runUpdate(["--workspace", root, "--report", "--json"]);
    vi.mocked(fsp.readFile).mockRestore();
    expect(failures).toBe(1);
    expect(payload.status).toBe("graph_update_complete");
    expect(payload.reasons.join(" ")).toMatch(/incomplete|unreadable/i);
    // The writer refuses incomplete evidence: the old binding stays and does not describe the rewritten report.
    expect(bytes(root, BINDING).equals(bindingBefore)).toBe(true);
    expect(json(root, BINDING).reportSha256).not.toBe(sha256(bytes(root, REPORT)));
    const result = await freshness(root);
    expect(result.status).not.toBe("fresh");
    expect(result.isStale).toBe(true);
  });

  it("an input change after the evidence capture cannot bless the report (late hashes are never used)", async () => {
    const root = makeWorkspace(INVOICES);
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    fs.writeFileSync(path.join(root, "src", "invoice.ts"), INVOICE_EDITED);
    const moneyBefore = sha256(bytes(root, "src/money.ts"));
    capture.afterNextCapture = (workspace) => {
      fs.appendFileSync(path.join(workspace, "src", "money.ts"), "export const late = 1;\n");
    };
    const payload = await runUpdate(["--workspace", root, "--report", "--json"]);
    expect(payload.status).toBe("graph_update_complete");
    expect(capture.captured).toHaveLength(1);
    const captured = capture.captured[0] as { files: Array<{ path: string; contentHash: string }>; complete: boolean };
    const moneyCaptured = captured.files.find((file) => file.path === "src/money.ts")?.contentHash;
    expect(moneyCaptured).toBe(moneyBefore);
    expect(moneyCaptured).not.toBe(sha256(bytes(root, "src/money.ts")));
    expectReportBound(root);
    const result = await freshness(root);
    expect(result.status).toBe("stale");
    expect(result.isStale).toBe(true);
  });

  it("dry-run, updates without --report, and noop updates preserve report, binding and HTML byte-for-byte", async () => {
    const root = makeWorkspace(INVOICES);
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const exported = artifacts(root);
    fs.writeFileSync(path.join(root, "src", "invoice.ts"), INVOICE_EDITED);

    const dry = await runUpdate(["--workspace", root, "--dry-run", "--report", "--json"]);
    expect(dry.dryRun).toBe(true);
    expect(dry.writtenPaths).toEqual([]);
    expect(artifacts(root)).toEqual(exported);

    const noReport = await runUpdate(["--workspace", root, "--json"]);
    expect(noReport.status).toBe("graph_update_complete");
    const afterNoReport = artifacts(root);
    for (const rel of [REPORT, BINDING, HTML]) expect(afterNoReport[rel], rel).toBe(exported[rel]);
    expect(afterNoReport[".oag/graph.json"]).not.toBe(exported[".oag/graph.json"]);
    expect((await freshness(root)).status).toBe("stale");

    const noop = await runUpdate(["--workspace", root, "--report", "--json"]);
    expect(noop.status).toBe("graph_update_noop");
    expect(noop.writtenPaths).toEqual([]);
    expect(artifacts(root)).toEqual(afterNoReport);
    expect((await freshness(root)).status).toBe("stale"); // a noop does not repair an old report
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasShared, sourceShared, aliasKernel, sourceKernel] = await Promise.all([
      import("@openagentgraph/shared"),
      import("../../../shared/src/index.ts"),
      import("@openagentgraph/kernel/cli/graphWorkspace.js"),
      import("./graphWorkspace.js"),
    ]);
    expect(aliasShared.evaluateHandoffFreshness).toBe(sourceShared.evaluateHandoffFreshness);
    expect(aliasKernel.readHandoffFreshness).toBe(sourceKernel.readHandoffFreshness);
  });
});
