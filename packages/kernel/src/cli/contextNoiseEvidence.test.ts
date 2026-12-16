/**
 * Context-noise generated-artifact evidence through the real harness composition.
 *
 * Scanning, export, context generation and noise evaluation are real. Git is replaced only at the
 * existing subprocess boundary (child_process.execFileSync) so "Git unavailable" and "Git listed
 * these files" are deterministic; every other subprocess launch is blocked.
 */
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAgenticSdlcScorecard, evaluateContextNoise, type GraphContextNoiseSummary } from "@openagentgraph/shared";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { runGraphContextCli } from "./graphContext.js";
import {
  buildHarnessContextNoiseDiagnostics,
  buildWorkspaceAgenticSdlcScorecard,
  evaluateHarnessContextNoise,
  listHarnessGitignoreMissingPatterns,
  listHarnessRootPlanFiles,
  listHarnessTrackedGeneratedPaths,
} from "./graphHarnessMetadata.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { createDefaultScanPolicy } from "../scanPolicy.js";

vi.setConfig({ testTimeout: 90_000 });

const gitState = vi.hoisted(() => ({
  mode: "unavailable" as "unavailable" | "listed",
  root: "",
  listed: [] as string[],
  calls: [] as string[][],
  blocked: [] as string[],
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const execFileSync = ((command: string, args: readonly string[] = []) => {
    gitState.calls.push([command, ...args]);
    if (command !== "git") {
      gitState.blocked.push(command);
      throw new Error(`Unexpected subprocess blocked by test guard: ${command}`);
    }
    if (gitState.mode === "unavailable") {
      throw Object.assign(new Error("fatal: not a git repository (simulated)"), { status: 128 });
    }
    const sub = args[0] === "-C" ? args.slice(2) : args;
    if (sub[0] === "rev-parse" && sub[1] === "--is-inside-work-tree") return "true\n";
    if (sub[0] === "rev-parse" && sub[1] === "--show-toplevel") return `${gitState.root}\n`;
    if (sub[0] === "ls-files") return gitState.listed.map((entry) => `${entry}\0`).join("");
    throw new Error(`Unexpected git arguments in test: ${sub.join(" ")}`);
  }) as unknown as typeof actual.execFileSync;
  const block = (name: string) => ((...args: unknown[]) => {
    gitState.blocked.push(`${name}:${String(args[0] ?? "")}`);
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

/**
 * Root .gitignore of the failing revision-2 frontend pilot snapshot (commit 963a142c, blob 0e0ff75c), frozen as data.
 * Its last line made the non-Git fallback build an invalid regular expression, so export failed after graph.json.
 */
const PILOT_GITIGNORE = {
  lines: [
    "node_modules/",
    "dist/",
    "data/",
    ".env",
    "*.db",
    "/GRAPH_REPORT.md",
    "/HANDOFF-CURRENT.md",
    "*.vsix",
    ".playwright-mcp/",
    "test-results/",
    ".tmp-dev-logs/",
    ".tmp-dogfood-data/",
    "mcps/",
    "packages/vscode-extension/.vscode-test/",
    "packages/vscode-extension/webview-dist/",
    "packages/backend/scanner-tools/**/bin/",
    "packages/backend/scanner-tools/**/obj/",
    "",
    "# Local sibling working copies / exports — never commit into the base repo",
    "/OpenAgentGraph-base-review/",
    "/OpenAgentGraphPro/",
    "/OpenAgentGraphPro-export/",
    "/OpenAgentGraphPro-import/",
    "/OpenAgentGraphPro-separate/",
    "/OpenAgentGraphPro-local-remote.git/",
    "/OpenAgentGraphPro-phase0-export.zip",
    "/agent-tools/",
    "/terminals/",
    "",
    "# Local planning / review scratch notes - keep GitHub focused on product docs",
    "/PLAN*.md",
    "/MULTI-AGENT-HUB-DISCUSSION.md",
    "/OAGimprovement/",
    "/OpenAgentGraph-release-readiness-review.md",
    "/OAG-LEARN-PROPOSAL.md",
    "",
    "# Generated graph export artifacts from local fixture dogfood/export runs",
    "tests/fixtures/graph/**/.oag/",
    "tests/fixtures/graph/**/GRAPH_REPORT.md",
  ],
  sha256: "51D83922531D4F8694E4A1A2B5B78C58991BB30ECCBE097022629CFECC169BB4",
};

const REPORT = "GRAPH_REPORT.md";
const EXPORT_ARTIFACTS = [
  ".oag/graph-manifest.json", ".oag/graph.html", ".oag/graph.json", ".oag/handoff-freshness.json", ".oag/wiki/index.md", REPORT,
];
const GOAL = "Change discountedTotal used by invoiceTotal and identify its relevant test";
const PREFIX = "oag-noise-evidence-";
const STOP_TRACKING = /stop tracking/i;
const owned: string[] = [];

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  owned.push(root);
  for (const [rel, entry] of Object.entries(FIXTURE)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.text, "utf8");
    const digest = createHash("sha256").update(fs.readFileSync(target)).digest("hex").toUpperCase();
    expect(digest, `fixture ${rel} matches the sealed smoke input`).toBe(entry.sha256);
  }
  return root;
}

/** Leave generated output on disk the way an earlier export would (report plus .oag files). */
function addGeneratedOutput(root: string) {
  fs.writeFileSync(path.join(root, REPORT), "# OpenAgentGraph Handoff\n\n## Useful commands\n");
  fs.mkdirSync(path.join(root, ".oag", "wiki"), { recursive: true });
  fs.writeFileSync(path.join(root, ".oag", "graph.json"), "{}\n");
  fs.writeFileSync(path.join(root, ".oag", "wiki", "index.md"), "# Generated wiki\n");
}

function copyRepoFixture(name: string) {
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..", "tests", "fixtures", "graph", name);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
  owned.push(root);
  fs.cpSync(source, root, { recursive: true });
  return root;
}

function generated(summary: GraphContextNoiseSummary) {
  return summary.noiseItems.filter((item) => item.kind === "generated_artifact");
}

function indexedPaths(graph: { nodes: Array<{ path?: string }> }) {
  return graph.nodes.map((node) => node.path).filter((value): value is string => Boolean(value));
}

function sha256(file: string) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase();
}

/** The smoke fixture plus the frozen pilot .gitignore (no .git: Git discovery is forced unavailable). */
function makePilotGitignoreWorkspace() {
  const root = makeWorkspace();
  const target = path.join(root, ".gitignore");
  fs.writeFileSync(target, `${PILOT_GITIGNORE.lines.join("\n")}\n`, "utf8");
  expect(sha256(target), "frozen pilot .gitignore").toBe(PILOT_GITIGNORE.sha256);
  return root;
}

/** Workspace-relative path -> SHA-256 for every file under root. */
function fileHashes(root: string, dir = "", out: Record<string, string> = {}) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) fileHashes(root, rel, out);
    else out[rel] = sha256(path.join(root, rel));
  }
  return out;
}

/** Runs graph:context in-process and returns the payload with the exact document it printed. */
async function contextDocument(root: string, intent: string, json: boolean) {
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(" "));
  });
  const pack = (await runGraphContextCli([
    "--workspace", root, "--goal", GOAL, "--intent", intent, "--budget", "12000", "--include-verification", "--redact-root",
    ...(json ? ["--json"] : []),
  ])) as unknown as Record<string, any>;
  vi.mocked(console.log).mockRestore();
  expect(printed).toHaveLength(1);
  return { pack, document: printed[0]! };
}

function readFirstPaths(pack: Record<string, any>) {
  return (pack.readFirstNodes as Array<{ path?: string }>).map((node) => node.path);
}

/** Whether the exported graph records a file-level import (depends_on, scannerRelation module_dependency) from -> to. */
function recordedImport(root: string, from: string, to: string) {
  const graph = JSON.parse(fs.readFileSync(path.join(root, ".oag", "graph.json"), "utf8")) as {
    nodes: Array<{ id: string; kind: string; path?: string }>;
    edges: Array<{ kind: string; sourceNodeId: string; targetNodeId: string; metadata?: Record<string, unknown> }>;
  };
  const fileIds = (target: string) => new Set(graph.nodes.filter((node) => node.kind === "code_file" && node.path === target).map((node) => node.id));
  const sources = fileIds(from);
  const targets = fileIds(to);
  return graph.edges.some((edge) => edge.kind === "depends_on" && edge.metadata?.scannerRelation === "module_dependency"
    && sources.has(edge.sourceNodeId) && targets.has(edge.targetNodeId));
}

beforeEach(() => {
  gitState.mode = "unavailable";
  gitState.root = "";
  gitState.listed = [];
  gitState.calls = [];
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
  expect(gitState.blocked).toEqual([]);
});

describe("Git unavailable (non-repository): presence is not evidence", () => {
  it("does not charge the excluded root report or .oag output that merely exist on disk", async () => {
    const root = makeWorkspace();
    addGeneratedOutput(root);
    const scan = await runKernelWorkspaceScan(root);
    expect(indexedPaths(scan.unifiedGraph).filter((p) => p === REPORT || p.startsWith(".oag"))).toEqual([]);

    const diagnostics = buildHarnessContextNoiseDiagnostics(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(diagnostics.trackedGeneratedPaths).toEqual([]);
    expect(diagnostics.gitTrackedGeneratedPaths).toBeUndefined();
    expect(diagnostics.gitignoreMissingPatterns).toEqual([]);
    expect(listHarnessTrackedGeneratedPaths(root, { graph: scan.unifiedGraph })).toEqual([]);

    const { contextNoise } = evaluateHarnessContextNoise(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(generated(contextNoise)).toEqual([]);
    expect(contextNoise.recommendations.join("\n")).not.toMatch(STOP_TRACKING);
    expect(contextNoise.score).toBe(100);
    expect(gitState.calls.some((call) => call[0] === "git")).toBe(true);
  });

  it("export -> context keeps README, code references and fresh status without generated-artifact noise", async () => {
    const root = makeWorkspace();
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    expect(fs.existsSync(path.join(root, REPORT))).toBe(true);
    expect(fs.existsSync(path.join(root, ".oag", "graph.json"))).toBe(true);

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const pack = (await runGraphContextCli([
      "--workspace", root, "--goal", "Change discountedTotal used by invoiceTotal and identify its relevant test",
      "--intent", "code", "--mode", "code", "--budget", "12000", "--include-verification", "--redact-root", "--json",
    ])) as unknown as Record<string, any>;
    vi.mocked(console.log).mockRestore();

    expect(generated(pack.contextNoise)).toEqual([]);
    expect((pack.contextNoise.recommendations as string[]).join("\n")).not.toMatch(STOP_TRACKING);
    expect(pack.contextNoise.score).toBe(100);
    expect((pack.relevantDocs as Array<{ path: string }>).map((doc) => doc.path)).toContain("README.md");
    const readFirst = (pack.readFirstNodes as Array<{ path?: string }>).map((node) => node.path);
    // The implementations are read-first. With the verification lists the prose "test" request is not read-first evidence; the
    // requested test is reached through the unchanged likely-tests pairing over its recorded import of pricing.ts.
    expect(readFirst).toEqual(expect.arrayContaining(["src/pricing.ts", "src/invoice.ts"]));
    expect(recordedImport(root, "tests/pricing.test.ts", "src/pricing.ts")).toBe(true);
    expect(pack.taskVerification.likelyTests[0]).toBe("tests/pricing.test.ts");
    expect(pack.graphFreshness.status).toBe("fresh");
    expect(pack.graphFreshness.basis).toBe("content");
  });

  it("still warns, as indexed, about an explicitly included report (no stop-tracking advice)", async () => {
    const root = makeWorkspace();
    addGeneratedOutput(root);
    const scanPolicy = createDefaultScanPolicy({ includes: [{ pattern: REPORT, raw: REPORT, origin: "cli_include" }] });
    const scan = await runKernelWorkspaceScan(root, { scanPolicy });
    expect(indexedPaths(scan.unifiedGraph)).toContain(REPORT);

    const { contextNoise, contextNoiseDiagnostics } = evaluateHarnessContextNoise(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(contextNoiseDiagnostics.trackedGeneratedPaths).toEqual([REPORT]);
    const items = generated(contextNoise);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: REPORT, severity: "medium", evidence: ["indexed"] });
    expect(items[0]!.detail).toMatch(/indexed in the graph/i);
    expect(items[0]!.detail).not.toMatch(/tracked/i);
    expect(contextNoise.recommendations.join("\n")).not.toMatch(STOP_TRACKING);
  });

  it("keeps high severity for an explicitly included, actually indexed .oag artifact", async () => {
    const root = makeWorkspace();
    addGeneratedOutput(root);
    const scanPolicy = createDefaultScanPolicy({ includes: [{ pattern: ".oag", raw: ".oag", origin: "cli_include" }] });
    const scan = await runKernelWorkspaceScan(root, { scanPolicy });
    const oagIndexed = indexedPaths(scan.unifiedGraph).filter((p) => p.startsWith(".oag/"));
    expect(oagIndexed).toContain(".oag/wiki/index.md");

    const { contextNoise } = evaluateHarnessContextNoise(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    const item = generated(contextNoise).find((entry) => entry.path === ".oag/wiki/index.md");
    expect(item).toMatchObject({ severity: "high", evidence: ["indexed"] });
  });

  it("charges only indexed generated output in the noisy fixture copy; gitignore and other noise remain", async () => {
    const noisyRoot = copyRepoFixture("fixture-agentic-harness-noisy");
    const goodRoot = copyRepoFixture("fixture-agentic-harness-good");
    const noisyScan = await runKernelWorkspaceScan(noisyRoot);
    const goodScan = await runKernelWorkspaceScan(goodRoot);
    expect(fs.existsSync(path.join(noisyRoot, "build", "output.js"))).toBe(true);
    expect(indexedPaths(noisyScan.unifiedGraph)).not.toContain("build/output.js");

    const { contextNoise: noisy, contextNoiseDiagnostics } = evaluateHarnessContextNoise(noisyRoot, noisyScan.unifiedGraph, {
      kernelProfile: noisyScan.kernelProfile,
    });
    const items = generated(noisy);
    expect(items.map((item) => item.path)).toEqual(["generated-output.js"]);
    expect(items[0]!.evidence).toEqual(["indexed"]);
    expect(noisy.noiseItems.some((item) => item.kind === "stale_plan")).toBe(true);
    expect(noisy.noiseItems.some((item) => item.kind === "broken_doc_link")).toBe(true);
    // The .gitignore-protection check keeps its presence-based observation for non-Git workspaces.
    expect(contextNoiseDiagnostics.gitignoreMissingPatterns).toEqual(expect.arrayContaining(["build/", "coverage/"]));
    expect(listHarnessGitignoreMissingPatterns(noisyRoot, { graph: noisyScan.unifiedGraph })).toEqual(
      expect.arrayContaining(["build/", "coverage/"])
    );
    expect(noisy.score).toBeLessThanOrEqual(76);

    const good = evaluateContextNoise(goodScan.unifiedGraph, {
      trackedGeneratedPaths: listHarnessTrackedGeneratedPaths(goodRoot, { graph: goodScan.unifiedGraph }),
      rootPlanFiles: listHarnessRootPlanFiles(goodRoot),
    });
    expect(good.score).toBeGreaterThanOrEqual(80);
    expect(noisy.score).toBeLessThan(good.score);

    const scorecard = buildWorkspaceAgenticSdlcScorecard(noisyRoot, noisyScan.unifiedGraph, { kernelProfile: noisyScan.kernelProfile });
    const bare = buildAgenticSdlcScorecard({
      workspaceRoot: noisyRoot,
      graph: noisyScan.unifiedGraph,
      kernelProfile: noisyScan.kernelProfile,
      contextNoise: evaluateContextNoise(noisyScan.unifiedGraph),
    });
    const context = scorecard.categories.find((category) => category.id === "context_readiness");
    const bareContext = bare.categories.find((category) => category.id === "context_readiness");
    expect(context?.score).toBeLessThan(bareContext?.score ?? 100);
    expect(context?.gaps.some((gap) => /generated-output\.js|generated artifact/i.test(gap))).toBe(true);
  });
});

describe("Git listing succeeded", () => {
  it("distinguishes an empty listing from Git failure, and presence still is not tracking", async () => {
    const root = makeWorkspace();
    addGeneratedOutput(root);
    const scan = await runKernelWorkspaceScan(root);
    gitState.mode = "listed";
    gitState.root = root;
    gitState.listed = [];

    const diagnostics = buildHarnessContextNoiseDiagnostics(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(diagnostics.gitTrackedGeneratedPaths).toEqual([]);
    expect(diagnostics.trackedGeneratedPaths).toEqual([]);
    const { contextNoise } = evaluateHarnessContextNoise(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(generated(contextNoise)).toEqual([]);
    expect(contextNoise.score).toBe(100);
    expect(gitState.calls.some((call) => call.includes("ls-files"))).toBe(true);
  });

  it("warns, as tracked, about a Git-tracked report that the scanner excludes", async () => {
    const root = makeWorkspace();
    addGeneratedOutput(root);
    const scan = await runKernelWorkspaceScan(root);
    expect(indexedPaths(scan.unifiedGraph)).not.toContain(REPORT);
    gitState.mode = "listed";
    gitState.root = root;
    gitState.listed = ["README.md", REPORT, "src/pricing.ts"];

    expect(listHarnessTrackedGeneratedPaths(root, { graph: scan.unifiedGraph })).toEqual([REPORT]);
    const { contextNoise, contextNoiseDiagnostics } = evaluateHarnessContextNoise(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(contextNoiseDiagnostics.gitTrackedGeneratedPaths).toEqual([REPORT]);
    const items = generated(contextNoise);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ path: REPORT, severity: "medium", evidence: ["git_tracked"] });
    expect(items[0]!.detail).toMatch(/tracked by Git/i);
    expect(items[0]!.detail).toMatch(/not indexed/i);
    expect(contextNoise.recommendations.some((line) => STOP_TRACKING.test(line))).toBe(true);
    expect(contextNoise.score).toBe(90);
  });

  it("charges a report that is both Git-tracked and indexed once", async () => {
    const root = makeWorkspace();
    addGeneratedOutput(root);
    const scanPolicy = createDefaultScanPolicy({ includes: [{ pattern: REPORT, raw: REPORT, origin: "cli_include" }] });
    const scan = await runKernelWorkspaceScan(root, { scanPolicy });
    gitState.mode = "listed";
    gitState.root = root;
    gitState.listed = [REPORT];

    const { contextNoise } = evaluateHarnessContextNoise(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    const items = generated(contextNoise);
    expect(items).toHaveLength(1);
    expect(items[0]!.evidence).toEqual(["indexed", "git_tracked"]);
    expect(contextNoise.score).toBe(90);
  });
});

describe("non-Git workspace with the failing pilot snapshot's root .gitignore", () => {
  it("export completes with exactly its six artifacts; JSON and Markdown context then change nothing", async () => {
    const root = makePilotGitignoreWorkspace();
    const before = fileHashes(root);
    await runOfflineKernelGraphExport(root, { redactRoot: true });
    const exported = fileHashes(root);
    expect(Object.keys(exported).filter((rel) => !(rel in before)).sort()).toEqual(EXPORT_ARTIFACTS);
    for (const [rel, digest] of Object.entries(before)) expect(exported[rel], rel).toBe(digest);

    // The pilot's path: general intent served from the export cache.
    const general = await contextDocument(root, "general", true);
    expect(fileHashes(root)).toEqual(exported);
    expect(general.document.length).toBeLessThanOrEqual(12_000);
    expect(JSON.parse(general.document).goal).toBe(GOAL);
    expect(general.pack.status).toBe("graph_context_ready");
    expect(general.pack.workspaceRoot).toBe("<workspace>");
    expect(general.pack.fromCache).toBe(true);
    expect(general.pack.graphFreshness.status).toBe("fresh");
    expect(readFirstPaths(general.pack)).toEqual(expect.arrayContaining(["src/pricing.ts", "src/invoice.ts"]));
    expect(generated(general.pack.contextNoise)).toEqual([]);

    const markdown = await contextDocument(root, "general", false);
    expect(fileHashes(root)).toEqual(exported);
    expect(markdown.document.length).toBeLessThanOrEqual(12_000);
    expect(markdown.document.split("\n")[0]).toBe("# OAG Agent Context Pack");
    expect(markdown.document).toContain("Workspace: `<workspace>`");
    expect(markdown.document).toContain("## Read first");
    expect(markdown.document).toContain("`src/pricing.ts`");

    // Forced-rescan path (code intent requests coverage and rescans in memory).
    const code = await contextDocument(root, "code", true);
    expect(fileHashes(root)).toEqual(exported);
    expect(code.document.length).toBeLessThanOrEqual(12_000);
    // As above: implementations read-first; the requested test leads likely tests through pairing over its recorded import.
    expect(readFirstPaths(code.pack)).toEqual(expect.arrayContaining(["src/pricing.ts", "src/invoice.ts"]));
    expect(recordedImport(root, "tests/pricing.test.ts", "src/pricing.ts")).toBe(true);
    expect(code.pack.taskVerification.likelyTests).toContain("tests/pricing.test.ts");
    expect(code.pack.taskVerification.likelyTests[0]).toBe("tests/pricing.test.ts");
    expect(code.pack.graphFreshness.status).toBe("fresh");
  });

  it("context without any prior export runs its own diagnostics, writes nothing and does not claim freshness", async () => {
    const root = makePilotGitignoreWorkspace();
    const before = fileHashes(root);
    const { pack, document } = await contextDocument(root, "general", true);
    expect(fileHashes(root)).toEqual(before);
    expect(document.length).toBeLessThanOrEqual(12_000);
    expect(pack.fromCache).toBe(false);
    expect(pack.graphFreshness.status).not.toBe("fresh");
    expect(readFirstPaths(pack)).toEqual(expect.arrayContaining(["src/pricing.ts", "src/invoice.ts"]));
    expect(generated(pack.contextNoise)).toEqual([]);
  });

  it("keeps truthful generated-output evidence under the frozen rules", async () => {
    const root = makePilotGitignoreWorkspace();
    for (const rel of ["dist/bundle.js", "build/out.js", "tests/fixtures/graph/demo/coverage/GRAPH_REPORT.md"]) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), "generated\n");
    }
    const scan = await runKernelWorkspaceScan(root);

    // Git unavailable: presence is never tracking. dist/ is protected, the nested report is ignored by the
    // mid-path ** rule (so coverage/ is not charged), and the unprotected build/ output is still reported.
    const diagnostics = buildHarnessContextNoiseDiagnostics(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(diagnostics.gitTrackedGeneratedPaths).toBeUndefined();
    expect(diagnostics.trackedGeneratedPaths).toEqual([]);
    expect(diagnostics.gitignoreMissingPatterns).toEqual(["build/"]);
    expect(listHarnessGitignoreMissingPatterns(root, { graph: scan.unifiedGraph })).toEqual(["build/"]);

    // A successful (empty) Git listing is not the same as Git being unavailable: only tracked/indexed paths count.
    gitState.mode = "listed";
    gitState.root = root;
    gitState.listed = [];
    const listed = buildHarnessContextNoiseDiagnostics(root, scan.unifiedGraph, { kernelProfile: scan.kernelProfile });
    expect(listed.gitTrackedGeneratedPaths).toEqual([]);
    expect(listed.gitignoreMissingPatterns).toEqual([]);
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasShared, sourceShared, aliasKernel, sourceKernel] = await Promise.all([
      import("@openagentgraph/shared"),
      import("../../../shared/src/index.ts"),
      import("@openagentgraph/kernel/cli/graphHarnessMetadata.js"),
      import("./graphHarnessMetadata.js"),
    ]);
    expect(aliasShared.evaluateContextNoise).toBe(sourceShared.evaluateContextNoise);
    expect(aliasKernel.buildHarnessContextNoiseDiagnostics).toBe(sourceKernel.buildHarnessContextNoiseDiagnostics);
  });
});
