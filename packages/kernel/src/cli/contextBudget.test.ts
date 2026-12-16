/**
 * graph:context --budget is a hard limit on the emitted JSON or Markdown document (JavaScript string length,
 * excluding console.log's trailing newline). Real in-process runGraphContextCli on owned disposable fixtures:
 * the scanner runs for real behind a pass-through call counter; Git is "unavailable" at the subprocess boundary;
 * every other subprocess is blocked. Output is captured from console.log and measured as emitted.
 */
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GraphContextBudgetError } from "@openagentgraph/shared";
import { runGraphContextCli } from "./graphContext.js";
import { parseGraphWorkspaceArgv } from "./graphWorkspace.js";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";

vi.setConfig({ testTimeout: 90_000 });

vi.mock("../scanner/kernel/scanKernel.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../scanner/kernel/scanKernel.js")>();
  return { ...actual, runKernelWorkspaceScan: vi.fn(actual.runKernelWorkspaceScan) }; // pass-through counter only
});
const scanSpy = vi.mocked(runKernelWorkspaceScan);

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
    execFileSync, spawn: block("spawn"), spawnSync: block("spawnSync"), execFile: block("execFile"),
    exec: block("exec"), execSync: block("execSync"), fork: block("fork"),
  };
  return { ...actual, ...guarded, default: { ...actual, ...guarded } };
});

const FIXTURE: Record<string, string> = {
  "package.json": '{"name":"oag-budget-fixture","version":"0.0.0","private":true,"type":"module"}\n',
  "tsconfig.json": '{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","strict":true},"include":["src/**/*.ts","tests/**/*.ts"]}\n',
  "README.md": "# Billing fixture\n\nLedger totals — ünïcödé 𝄞 \"quoted\" notes.\n",
  "src/ledger.ts": "export function formatLedger(value: number): string {\n  return value.toFixed(2);\n}\n",
  "src/billing.ts": 'import { formatLedger } from "./ledger.js";\nimport { adjust } from "./legacy/adjust.js";\nimport { z } from "zod";\nexport function billingTotal(amount: number): string {\n  return formatLedger(adjust(amount)) + String(z);\n}\n',
  "src/util/unknown.ts": "export const unknownValue = 1;\n",
  "tests/billing.test.ts": 'import { billingTotal } from "../src/billing.js";\nexport function testBillingTotal(): void {\n  if (billingTotal(1) === "") throw new Error("empty");\n}\n',
};
const GOAL = "Explain how billingTotal formats ledger amounts";
const PREFIX = "oag-budget-ctx-";
const owned: string[] = [];

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  owned.push(root);
  for (const [rel, text] of Object.entries(FIXTURE)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text, "utf8");
  }
  return root;
}

// Block body: a function returned from beforeEach would be run by Vitest as a teardown callback.
beforeEach(() => {
  scanSpy.mockClear();
});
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
afterAll(() => expect(guard.blocked).toEqual([]));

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
  if (fs.existsSync(path.join(root, "GRAPH_REPORT.md"))) {
    out["GRAPH_REPORT.md"] = createHash("sha256").update(fs.readFileSync(path.join(root, "GRAPH_REPORT.md"))).digest("hex");
  }
  return out;
}

/** Runs the CLI in process; returns the emitted document(s) or the thrown error. */
async function run(root: string, budget: string | undefined, json: boolean, flags: string[] = [], goal = GOAL) {
  const emitted: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((value?: unknown) => { emitted.push(String(value)); });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const payload = await runGraphContextCli([
      "--workspace", root, "--goal", goal, "--intent", "general", ...(budget === undefined ? [] : ["--budget", budget]),
      ...(json ? ["--json"] : []), ...flags,
    ]);
    return { payload: payload as unknown as Record<string, any>, emitted };
  } catch (error) {
    return { error: error as GraphContextBudgetError, emitted };
  } finally {
    log.mockRestore();
    warn.mockRestore();
  }
}

describe("budget parsing", () => {
  it("keeps the context default, makes explicit values exact, and rejects invalid inputs; query defaults are unchanged", () => {
    const omitted = parseGraphWorkspaceArgv([], "context").options as unknown as Record<string, unknown>;
    expect(omitted.budgetExplicit).toBe(false);
    for (const value of ["40", "1500", "12000"]) {
      const parsed = parseGraphWorkspaceArgv(["--budget", value], "context").options as unknown as Record<string, unknown>;
      expect(parsed.budget).toBe(Number(value));
      expect(parsed.budgetExplicit).toBe(true);
    }
    for (const value of ["0", "-3", "1.5", "40junk", "1e4", " 40", "Infinity", "9007199254740993", "0x10", "+40"]) {
      expect(() => parseGraphWorkspaceArgv(["--budget", value], "context"), value).toThrow(/--budget/);
    }
    expect(parseGraphWorkspaceArgv([], "query").options.budget).toBe(40);
    expect(parseGraphWorkspaceArgv(["--budget", "7"], "query").options.budget).toBe(7);
  });

  it("fails invalid context budgets before scanning or emitting output", async () => {
    const root = makeWorkspace();
    const outcome = await run(root, "40junk", true);
    expect(outcome.error?.message).toMatch(/--budget/);
    expect(outcome.emitted).toEqual([]);
    expect(scanSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, ".oag"))).toBe(false);
  });
});

describe("graph:context verification flags", () => {
  it.each([
    { label: "JSON default", json: true, flags: [], enabled: true },
    { label: "Markdown default", json: false, flags: [], enabled: true },
    { label: "JSON opt-out", json: true, flags: ["--no-verification"], enabled: false },
    { label: "Markdown opt-out", json: false, flags: ["--no-verification"], enabled: false },
    { label: "explicit opt-in", json: true, flags: ["--include-verification"], enabled: true },
    { label: "opt-out last", json: true, flags: ["--include-verification", "--no-verification"], enabled: false },
    { label: "opt-in last", json: true, flags: ["--no-verification", "--include-verification"], enabled: true },
  ])("fits the default budget with verification $label", async ({ json, flags, enabled }) => {
    const root = makeWorkspace();
    const outcome = await run(root, undefined, json, flags, "fix the billing calculation in src/billing.ts");
    expect(outcome.error).toBeUndefined();
    expect(outcome.emitted).toHaveLength(1);
    const document = outcome.emitted[0]!;
    expect(document.length).toBeLessThanOrEqual(12_000);
    if (json) {
      const pack = JSON.parse(document);
      if (enabled) {
        expect(pack.taskVerification.likelyFiles).toContain("src/billing.ts");
        expect(pack.taskVerification.likelyTests).toContain("tests/billing.test.ts");
      } else {
        expect(pack).not.toHaveProperty("taskVerification");
      }
    } else if (enabled) {
      expect(document).toContain("## Verification plan");
      expect(document).toContain('- `src/billing.ts`');
      expect(document).toContain('- test: `tests/billing.test.ts`');
    } else {
      expect(document).not.toContain("## Verification plan");
    }
  });
});

describe("graph:context enforces the budget on the emitted document", () => {
  it("treats an explicit --budget 40 as 40 (explicit failure), and the omitted default as 12000", async () => {
    const root = makeWorkspace();
    const forty = await run(root, "40", true);
    expect(forty.error).toBeInstanceOf(GraphContextBudgetError);
    expect(forty.error?.requestedBudget).toBe(40);
    expect(forty.emitted).toEqual([]);

    const defaulted = await run(root, undefined, true);
    expect(defaulted.emitted).toHaveLength(1);
    expect(defaulted.emitted[0]!.length).toBeLessThanOrEqual(12_000);
    const parsed = JSON.parse(defaulted.emitted[0]!);
    expect(parsed.budget).toBe(12_000);
    expect(parsed.fromCache).toBe(false);
    expect(fs.existsSync(path.join(root, ".oag"))).toBe(false);
  });

  for (const json of [true, false]) {
    const format = json ? "JSON" : "Markdown";
    it(`${format}: fits at the reported trimmed size; bounded probes below it fit their own budget or fail with no output`, async () => {
      const root = makeWorkspace();
      const probe = await run(root, "200", json);
      expect(probe.error).toBeInstanceOf(GraphContextBudgetError);
      expect(probe.emitted).toEqual([]);
      // The emitted document embeds the budget value ("budget": N, "Truncated: yes (budget N chars)"), so the size
      // measured at one budget can differ by its digit count from the size at another: iterate to the boundary.
      let minimum = probe.error!.measuredSize;
      for (let step = 0; step < 4; step += 1) {
        const candidate = await run(root, String(minimum), json);
        if (!candidate.error) break;
        expect(candidate.emitted).toEqual([]);
        minimum = candidate.error.measuredSize;
      }

      const fits = await run(root, String(minimum), json);
      expect(fits.error).toBeUndefined();
      expect(fits.emitted).toHaveLength(1);
      const document = fits.emitted[0]!;
      expect(document.length).toBeLessThanOrEqual(minimum);
      if (json) {
        const payload = JSON.parse(document);
        expect(payload.budget).toBe(minimum);
        expect(payload.fromCache).toBe(false);
        expect(payload.truncated).toBe(true);
        expect(payload.dependencyEvidence.status).toBe("unresolved_recorded");
        expect(payload.dependencyEvidence.unresolvedOccurrenceCount).toBe(1);
        // The real scanner records explicit zeros here, so the one known occurrence is exact (no unknown results).
        expect(payload.dependencyEvidence.occurrenceCountIsLowerBound).toBe(false);
        expect(payload.dependencyEvidence.filesWithUnknownResult).toBe(0);
        expect(payload.coverageWarnings.map((w: { code: string }) => w.code)).toContain("unresolved_dependencies_recorded");
      } else {
        expect(document).toMatch(/Truncated: yes/);
        expect(document).toContain("## Dependency resolution evidence");
        expect(document).toMatch(/1 unresolved relative import occurrence/);
      }

      // The reported trimmed size is not a proven minimum (trimming can add warning/accounting overhead), so budgets just
      // below it may still fit. A small fixed set of probes, one rescan each: every success's emitted string fits its own
      // requested budget; every failure reports that budget exactly and emits nothing. Observations are logged.
      const observations: Array<{ budget: number; fit: boolean; length?: number; measuredSize?: number }> = [
        { budget: minimum, fit: true, length: document.length },
      ];
      for (const budget of [minimum - 1, minimum - 2, minimum - 25, minimum - 200]) {
        const outcome = await run(root, String(budget), json);
        if (outcome.error) {
          expect(outcome.error).toBeInstanceOf(GraphContextBudgetError);
          expect(outcome.error.requestedBudget).toBe(budget);
          expect(outcome.error.measuredSize).toBeGreaterThan(budget);
          expect(outcome.emitted).toEqual([]);
          observations.push({ budget, fit: false, measuredSize: outcome.error.measuredSize });
        } else {
          expect(outcome.emitted).toHaveLength(1);
          expect(outcome.emitted[0]!.length, `success at ${budget}`).toBeLessThanOrEqual(budget);
          if (json) expect(JSON.parse(outcome.emitted[0]!).budget).toBe(budget);
          observations.push({ budget, fit: true, length: outcome.emitted[0]!.length });
        }
      }
      console.info(`[cli budget observations ${format}] ${JSON.stringify(observations)}`);
      expect(fs.existsSync(path.join(root, ".oag"))).toBe(false);
    });
  }

  it("leaves exported artifacts byte-identical across successful and budget-failed context calls", async () => {
    const root = makeWorkspace();
    await runOfflineKernelGraphExport(root, { redactRoot: true }); // explicit setup, not part of the read-only claim
    const before = artifacts(root);
    const ok = await run(root, undefined, true);
    expect(ok.error).toBeUndefined();
    expect(JSON.parse(ok.emitted[0]!).fromCache).toBe(true);
    const failed = await run(root, "300", false);
    expect(failed.error).toBeInstanceOf(GraphContextBudgetError);
    expect(failed.emitted).toEqual([]);
    expect(artifacts(root)).toEqual(before);
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasShared, sourceShared] = await Promise.all([
      import("@openagentgraph/shared"),
      import("../../../shared/src/index.ts"),
    ]);
    expect(aliasShared.buildGraphAgentContextPack).toBe(sourceShared.buildGraphAgentContextPack);
  });
});
