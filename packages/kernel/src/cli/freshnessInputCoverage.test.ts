/**
 * Handoff freshness input coverage: ignore-file read failures and inherited TypeScript config.
 *
 * Real scanning, export, fingerprinting, and freshness evaluation run in-process on owned temp
 * fixtures derived from the six-file invoice smoke fixture. Only narrow I/O faults are injected
 * (one named ignore/config path failing to read), and non-git subprocess launches are blocked.
 * Graph, fingerprint, and freshness logic are never mocked.
 */
import { createHash } from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { runGraphContextCli } from "./graphContext.js";
import { readHandoffFreshness } from "./graphWorkspace.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { collectWorkspaceFileFingerprints } from "../scanner/kernel/graphFingerprints.js";
import { GRAPH_INCREMENTAL_TOOL_VERSION } from "../scanner/kernel/graphIncrementalScan.js";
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

/**
 * Inherited-config variant: tsconfig.json extends a NON-marker file, which extends another.
 * The `paths` alias lives only in the extends target and decides how invoice.ts resolves pricing.
 */
const TARGET = "config/compiler-options.json";
const TRANSITIVE = "config/base/strict.json";
const TARGET_TEXT = '{"extends":"./base/strict.json","compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext","paths":{"@lib/*":["../src/*"]}}}\n';
const TRANSITIVE_TEXT = '{"compilerOptions":{"strict":true}}\n';
const EXTENDS_VARIANT: Record<string, string> = {
  "tsconfig.json": '{"extends":"./config/compiler-options.json","include":["src/**/*.ts","tests/**/*.ts"]}\n',
  [TARGET]: TARGET_TEXT,
  [TRANSITIVE]: TRANSITIVE_TEXT,
  "src/invoice.ts": 'import { discountedTotal } from "@lib/pricing.js";\nexport function invoiceTotal(subtotal: number): number {\n  return discountedTotal(subtotal, 0.1);\n}\n',
};

const REPORT = "GRAPH_REPORT.md";
const BINDING = path.join(".oag", "handoff-freshness.json");
const CONTAINER_PREFIX = "oag-input-cov-";
const ownedContainers: string[] = [];

/** Owned container `<tmp>/oag-input-cov-*` holding the workspace at `<container>/ws`. */
function makeWorkspace(overrides: Record<string, string> = {}) {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), CONTAINER_PREFIX));
  ownedContainers.push(container);
  const root = path.join(container, "ws");
  for (const [rel, entry] of Object.entries(FIXTURE)) {
    if (rel in overrides) continue;
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.text, "utf8");
    const digest = createHash("sha256").update(fs.readFileSync(target)).digest("hex").toUpperCase();
    expect(digest, `fixture ${rel} matches the sealed smoke input`).toBe(entry.sha256);
  }
  for (const [rel, text] of Object.entries(overrides)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, "utf8");
  }
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  const tmp = path.resolve(os.tmpdir());
  for (const container of ownedContainers.splice(0)) {
    const resolved = path.resolve(container);
    // Remove only this suite's own validated temp containers.
    if (path.dirname(resolved) === tmp && path.basename(resolved).startsWith(CONTAINER_PREFIX)) {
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

/** Freshness as seen after a later scan (timestamp deliberately newer than the report). */
async function freshness(root: string) {
  return (await readHandoffFreshness(root, new Date(Date.now() + 60_000).toISOString())) as unknown as Record<string, any>;
}

async function inventory(root: string, scanPolicy?: ReturnType<typeof createDefaultScanPolicy>) {
  return (await collectWorkspaceFileFingerprints(root, scanPolicy ? { scanPolicy } : undefined)) as unknown as Record<string, any>;
}

async function runContext(root: string) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const pack = await runGraphContextCli([
    "--workspace", root, "--goal", "Change discountedTotal used by invoiceTotal", "--intent", "code",
    "--mode", "code", "--budget", "12000", "--redact-root", "--json",
  ]);
  vi.mocked(console.log).mockRestore();
  return pack as unknown as Record<string, any>;
}

function simulatedEacces(label: string) {
  return Object.assign(new Error(`simulated EACCES: ${label}`), { code: "EACCES" });
}

function pathEndsWith(file: unknown, suffix: string) {
  return typeof file === "string" && file.replace(/\\/g, "/").toLowerCase().endsWith(suffix.toLowerCase());
}

/** Fail async reads (fs/promises.readFile) of exactly one workspace path, e.g. "/ws/.oagignore". */
function failAsyncReadsOf(suffix: string) {
  const original = fsp.readFile.bind(fsp);
  return vi.spyOn(fsp, "readFile").mockImplementation(((file: unknown, ...rest: unknown[]) =>
    pathEndsWith(file, suffix)
      ? Promise.reject(simulatedEacces(suffix))
      : (original as (...args: unknown[]) => Promise<unknown>)(file, ...rest)) as typeof fsp.readFile);
}

/** Fail sync reads (fs.readFileSync) of exactly one workspace path. */
function failSyncReadsOf(suffix: string) {
  const original = fs.readFileSync.bind(fs);
  return vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
    if (pathEndsWith(file, suffix)) throw simulatedEacces(suffix);
    return (original as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync);
}

function configInput(evidence: Record<string, any>, rel: string) {
  return (evidence.configInputs as Array<Record<string, any>> | undefined)?.find((record) => record.path === rel);
}

function dependencyEdges(graph: Awaited<ReturnType<typeof runKernelWorkspaceScan>>["unifiedGraph"]) {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  return graph.edges
    .filter((edge) => edge.kind === "depends_on")
    .map((edge) => `${byId.get(edge.sourceNodeId)?.path}->${byId.get(edge.targetNodeId)?.path}`)
    .sort();
}

describe("ignore-file read failures are never certified fresh", () => {
  it("comment-only root .oagignore: fresh, then unreadable -> unverified with incomplete evidence, then recovered -> fresh", async () => {
    const root = makeWorkspace({ ".oagignore": "# no rules yet\n" });
    await exportFull(root);
    expect((await freshness(root)).status).toBe("fresh");
    expect((await inventory(root)).complete).toBe(true);

    const fault = failAsyncReadsOf("/ws/.oagignore");
    const evidence = await inventory(root);
    expect(evidence.complete).toBe(false);
    expect(evidence.unreadablePaths).toContain(".oagignore");
    const result = await freshness(root);
    expect(result.status).toBe("unverified");
    expect(result.isStale).toBe(true);
    expect(result.basis).toBe("content");
    const pack = await runContext(root);
    expect(pack.graphFreshness.status).toBe("unverified");
    expect(pack.graphFreshness.isStale).toBe(true);
    fault.mockRestore();

    const recovered = await inventory(root);
    expect(recovered.complete).toBe(true);
    expect(recovered.unreadablePaths).toEqual([]);
    expect((await freshness(root)).status).toBe("fresh");
  });

  it("rule-bearing root .oagignore that becomes unreadable is unverified, never fresh", async () => {
    const root = makeWorkspace({ ".oagignore": "docs/\n", "docs/guide.md": "# Guide\n\nPricing notes.\n" });
    await exportFull(root);
    expect((await inventory(root)).files.map((file: { path: string }) => file.path)).not.toContain("docs/guide.md");
    expect((await freshness(root)).status).toBe("fresh");

    const fault = failAsyncReadsOf("/ws/.oagignore");
    const evidence = await inventory(root);
    expect(evidence.complete).toBe(false);
    expect(evidence.unreadablePaths).toContain(".oagignore");
    const result = await freshness(root);
    expect(result.status).toBe("unverified");
    expect(result.isStale).toBe(true);
    fault.mockRestore();
    expect((await freshness(root)).status).toBe("fresh");
  });

  it("a selected nested ignore source (tests/.gitignore) that cannot be read makes evidence incomplete", async () => {
    const root = makeWorkspace({ "tests/.gitignore": "# nested, no rules\n" });
    await exportFull(root);
    expect((await freshness(root)).status).toBe("fresh");

    const fault = failAsyncReadsOf("/ws/tests/.gitignore");
    const evidence = await inventory(root);
    expect(evidence.complete).toBe(false);
    expect(evidence.unreadablePaths).toEqual(["tests/.gitignore"]);
    expect((await freshness(root)).status).toBe("unverified");
    fault.mockRestore();
    expect((await freshness(root)).status).toBe("fresh");
  });

  it("genuinely absent and unselected ignore files do not make evidence incomplete", async () => {
    const root = makeWorkspace({ ".dockerignore": "src/\n" });
    expect(fs.existsSync(path.join(root, ".oagignore"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".gitignore"))).toBe(false);
    await exportFull(root);
    const evidence = await inventory(root);
    expect(evidence.complete).toBe(true);
    expect(evidence.unreadablePaths).toEqual([]);
    expect((await freshness(root)).status).toBe("fresh");

    // .dockerignore is not a default source, so its failure is irrelevant to default evidence ...
    failAsyncReadsOf("/ws/.dockerignore");
    expect((await inventory(root)).complete).toBe(true);
    expect((await freshness(root)).status).toBe("fresh");
    // ... but once selected by policy, the same failure makes that policy's evidence incomplete.
    const withDocker = createDefaultScanPolicy({ ignoreSources: ["gitignore", "oagignore", "dockerignore"] });
    const selected = await inventory(root, withDocker);
    expect(selected.complete).toBe(false);
    expect(selected.unreadablePaths).toEqual([".dockerignore"]);
  });
});

describe("inherited TypeScript configuration inputs", () => {
  it("the scanner consumes a non-marker extends target: its paths alias decides a dependency edge", async () => {
    const root = makeWorkspace(EXTENDS_VARIANT);
    expect(dependencyEdges((await runKernelWorkspaceScan(root)).unifiedGraph)).toContain("src/invoice.ts->src/pricing.ts");
    const withoutAlias = TARGET_TEXT.replace(',"paths":{"@lib/*":["../src/*"]}', "");
    fs.writeFileSync(path.join(root, TARGET), withoutAlias);
    expect(dependencyEdges((await runKernelWorkspaceScan(root)).unifiedGraph)).not.toContain("src/invoice.ts->src/pricing.ts");

    // The target is not an indexed/marker file, so only config coverage can make it an input.
    const evidence = await inventory(root);
    expect(evidence.files.map((file: { path: string }) => file.path)).not.toContain(TARGET);
    expect(configInput(evidence, TARGET)).toEqual({
      path: TARGET,
      exists: true,
      contentHash: createHash("sha256").update(withoutAlias).digest("hex"),
    });
    expect(configInput(evidence, TRANSITIVE)?.exists).toBe(true);
  });

  it("an unchanged extends chain stays fresh; target edits (incl. same-size, restored mtime) are stale; re-export rebinds", async () => {
    const root = makeWorkspace(EXTENDS_VARIANT);
    await exportFull(root);
    const bound = await inventory(root);
    expect(bound.complete).toBe(true);
    for (const rel of ["tsconfig.json", TARGET, TRANSITIVE]) {
      const record = configInput(bound, rel);
      expect(record?.exists, rel).toBe(true);
      expect(record?.contentHash, rel).toBe(createHash("sha256").update(fs.readFileSync(path.join(root, rel))).digest("hex"));
    }
    expect((await freshness(root)).status).toBe("fresh");

    const future = new Date(Date.now() + 3_600_000);
    fs.utimesSync(path.join(root, TARGET), future, future);
    expect((await freshness(root)).status).toBe("fresh");

    fs.writeFileSync(path.join(root, TARGET), TARGET_TEXT.replace('"module":"NodeNext",', '"module":"NodeNext","declaration":true,'));
    const edited = await freshness(root);
    expect(edited.status).toBe("stale");
    expect(edited.isStale).toBe(true);
    await exportFull(root);
    expect((await freshness(root)).status).toBe("fresh");

    const file = path.join(root, TARGET);
    const before = fs.statSync(file);
    const sameSize = fs.readFileSync(file, "utf8").replace("ES2022", "ES2021");
    fs.writeFileSync(file, sameSize);
    expect(fs.statSync(file).size).toBe(before.size);
    fs.utimesSync(file, before.atime, before.mtime);
    expect((await freshness(root)).status).toBe("stale");
    await exportFull(root);
    expect((await freshness(root)).status).toBe("fresh");
  });

  it("a transitive dependency change or disappearance is stale; restoring its bytes recovers fresh", async () => {
    const root = makeWorkspace(EXTENDS_VARIANT);
    await exportFull(root);
    expect((await freshness(root)).status).toBe("fresh");
    const transitive = path.join(root, TRANSITIVE);

    fs.writeFileSync(transitive, TRANSITIVE_TEXT.replace('"strict":true', '"strict":false'));
    expect((await freshness(root)).status).toBe("stale");
    fs.writeFileSync(transitive, TRANSITIVE_TEXT);
    expect((await freshness(root)).status).toBe("fresh");

    fs.rmSync(transitive);
    const missing = await inventory(root);
    expect(missing.complete).toBe(true);
    expect(configInput(missing, TRANSITIVE)?.exists).toBe(false);
    expect((await freshness(root)).status).toBe("stale");
    fs.writeFileSync(transitive, TRANSITIVE_TEXT);
    expect((await freshness(root)).status).toBe("fresh");
  });

  it("covers malformed and cyclic extends chains by the exact bytes TypeScript read", async () => {
    const cyclic = makeWorkspace({
      "tsconfig.json": '{"extends":"./config/a.json","include":["src/**/*.ts","tests/**/*.ts"]}\n',
      "config/a.json": '{"extends":"./b.json","compilerOptions":{"strict":true}}\n',
      "config/b.json": '{"extends":"./a.json"}\n',
    });
    await exportFull(cyclic);
    const cycle = await inventory(cyclic);
    expect(cycle.complete).toBe(true);
    expect(configInput(cycle, "config/a.json")?.exists).toBe(true);
    expect(configInput(cycle, "config/b.json")?.exists).toBe(true);
    expect((await freshness(cyclic)).status).toBe("fresh");
    fs.writeFileSync(path.join(cyclic, "config/b.json"), "{}\n");
    expect((await freshness(cyclic)).status).toBe("stale");

    // Malformed target: TypeScript's lenient read still follows its extends; every byte it read is
    // recorded, so the state is deterministic (fresh while unchanged, stale once edited).
    const malformed = makeWorkspace({ ...EXTENDS_VARIANT, [TARGET]: '{"extends":"./base/strict.json","compilerOptions":{"target":\n' });
    await exportFull(malformed);
    const partial = await inventory(malformed);
    expect(partial.complete).toBe(true);
    expect(configInput(partial, TARGET)?.exists).toBe(true);
    expect((await freshness(malformed)).status).toBe("fresh");
    fs.writeFileSync(path.join(malformed, TARGET), TARGET_TEXT);
    expect((await freshness(malformed)).status).toBe("stale");
  });

  // [label, arrange, expected uncovered reason, path fragment fingerprinting must never read]
  const uncovered: Array<[string, (root: string) => void, string, string]> = [
    ["an extends target outside the workspace", (root) => {
      fs.mkdirSync(path.join(root, "..", "shared"), { recursive: true });
      fs.writeFileSync(path.join(root, "..", "shared", "base.json"), TRANSITIVE_TEXT);
      fs.writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"../shared/base.json","include":["src/**/*.ts","tests/**/*.ts"]}\n');
    }, "outside-workspace", "/shared/base.json"],
    ["a package extends resolved through node_modules", (root) => {
      const pkg = path.join(root, "node_modules", "@fixture", "tsconfig-base");
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"@fixture/tsconfig-base","version":"1.0.0"}\n');
      fs.writeFileSync(path.join(pkg, "tsconfig.json"), TRANSITIVE_TEXT);
      fs.writeFileSync(path.join(root, "tsconfig.json"), '{"extends":"@fixture/tsconfig-base/tsconfig.json","include":["src/**/*.ts","tests/**/*.ts"]}\n');
    }, "excluded-by-policy", "/ws/node_modules/"],
    ["an extends target excluded by .oagignore", (root) => {
      fs.writeFileSync(path.join(root, ".oagignore"), "config/\n");
    }, "excluded-by-policy", "/ws/config/"],
  ];

  for (const [label, arrange, reason, forbidden] of uncovered) {
    it(`reports ${label} as unverified, never fresh`, async () => {
      const root = makeWorkspace(EXTENDS_VARIANT);
      arrange(root);
      const reads = vi.spyOn(fs, "readFileSync");
      const evidence = await inventory(root);
      const readPaths = reads.mock.calls.map((call) => String(call[0]).replace(/\\/g, "/"));
      reads.mockRestore();
      expect(readPaths.filter((file) => file.includes(forbidden))).toEqual([]);
      expect(evidence.complete).toBe(false);
      expect((evidence.uncoveredInputs as Array<{ reason: string }>).map((entry) => entry.reason)).toContain(reason);

      await exportFull(root);
      expect(fs.existsSync(path.join(root, BINDING))).toBe(false);
      const result = await freshness(root);
      expect(result.status).toBe("unverified");
      expect(result.isStale).toBe(true);
    });
  }

  it("an extends target that cannot be read is unverified until it can be read again", async () => {
    const root = makeWorkspace(EXTENDS_VARIANT);
    await exportFull(root);
    expect((await freshness(root)).status).toBe("fresh");
    const fault = failSyncReadsOf(`/ws/${TARGET}`);
    const evidence = await inventory(root);
    expect(evidence.complete).toBe(false);
    expect(evidence.unreadablePaths).toEqual([TARGET]);
    expect((await freshness(root)).status).toBe("unverified");
    fault.mockRestore();
    expect((await freshness(root)).status).toBe("fresh");
  });

  it("does not accept a pre-correction (v1) binding even when its old digest still matches", async () => {
    const root = makeWorkspace(EXTENDS_VARIANT);
    await exportFull(root);
    const bindingPath = path.join(root, BINDING);
    const current = JSON.parse(fs.readFileSync(bindingPath, "utf8"));

    // The pre-correction digest: tool version, ignore rules, and indexed files only.
    const v1Digest = async () => {
      const evidence = await inventory(root);
      const files = (evidence.files as Array<{ path: string; contentHash: string }>)
        .filter((file) => file.path.toLowerCase() !== REPORT.toLowerCase())
        .map((file) => [file.path, file.contentHash] as const)
        .sort((left, right) => left[0].localeCompare(right[0]));
      return {
        count: files.length,
        digest: createHash("sha256").update(JSON.stringify({
          incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
          ignoreRuleFingerprint: evidence.ignoreRuleFingerprint,
          files,
        })).digest("hex"),
      };
    };
    const legacy = await v1Digest();
    const { configInputCount: _unused, ...v1Fields } = current;
    fs.writeFileSync(bindingPath, JSON.stringify({
      ...v1Fields,
      schemaVersion: "oag.handoff-binding/1",
      inputDigest: legacy.digest,
      inputFileCount: legacy.count,
    }, null, 2));

    fs.writeFileSync(path.join(root, TARGET), TARGET_TEXT.replace(',"paths":{"@lib/*":["../src/*"]}', ""));
    expect((await v1Digest()).digest).toBe(legacy.digest); // the old formula cannot see this change
    const result = await freshness(root);
    expect(result.status).toBe("unverified");
    expect(result.isStale).toBe(true);

    await exportFull(root);
    expect((await freshness(root)).status).toBe("fresh");
  });
});

describe("task-local source resolution (verified only under the task Vitest config)", () => {
  it.runIf(process.env.OAG_VERIFY_SOURCE_ALIASES === "1")("resolves shared and kernel imports to source", async () => {
    const [aliasShared, sourceShared, aliasKernel, sourceKernel] = await Promise.all([
      import("@openagentgraph/shared"),
      import("../../../shared/src/index.ts"),
      import("@openagentgraph/kernel/scanner/kernel/graphFingerprints.js"),
      import("../scanner/kernel/graphFingerprints.js"),
    ]);
    expect(aliasShared.evaluateHandoffFreshness).toBe(sourceShared.evaluateHandoffFreshness);
    expect(aliasKernel.collectWorkspaceFileFingerprints).toBe(sourceKernel.collectWorkspaceFileFingerprints);
  });
});
