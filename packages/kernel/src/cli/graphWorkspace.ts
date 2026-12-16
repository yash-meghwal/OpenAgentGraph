import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import type {
  GraphIncrementalManifest,
  GraphPathMode,
  GraphQueryIntentMode,
  GraphTaskLensId,
  UnifiedCodeGraph,
  WorkspaceKernelProfile,
} from "@openagentgraph/shared";
import {
  CODE_GRAPH_SCHEMA_VERSION,
  GRAPH_TASK_LENS_DEFINITIONS,
  parseGraphQueryIntentMode,
  type GraphHandoffFreshnessResult,
} from "@openagentgraph/shared";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import type { collectWorkspaceFileFingerprints } from "../scanner/kernel/graphFingerprints.js";
import { evaluateCachedGraphReuse, GRAPH_INCREMENTAL_TOOL_VERSION } from "../scanner/kernel/graphIncrementalScan.js";
import { evaluateHandoffContentFreshness } from "./handoffFreshness.js";
import { isPathInsideRoot } from "../productGraphHandoffTrust.js";
import { readRequiredCliValue } from "./productGraphDataDir.js";
import {
  createDefaultScanPolicy,
  fingerprintScanPolicy,
  parseScanPolicyFromArgv,
  SCAN_POLICY_SCHEMA_VERSION,
  type ScanPolicy,
  type ScanPolicyDiagnostics,
} from "../scanPolicy.js";

export const GRAPH_EXPORT_DIR_NAME = ".oag";
export const GRAPH_JSON_FILE_NAME = "graph.json";
export const GRAPH_MANIFEST_FILE_NAME = "graph-manifest.json";
export const GRAPH_HTML_FILE_NAME = "graph.html";
export const GRAPH_WIKI_INDEX_FILE_NAME = "wiki/index.md";
export const GRAPH_HANDOFF_FILE_NAME = "GRAPH_REPORT.md";

export type GraphWorkspaceCliCommand = "query" | "path" | "explain" | "export" | "lens" | "check" | "docs-check" | "update" | "context" | "generic";

export interface GraphWorkspaceCliOptions {
  workspace?: string;
  json: boolean;
  suggest: boolean;
  refresh: boolean;
  dfs: boolean;
  budget: number;
  /** True when --budget was given (graph:context keeps its own default when it was not). */
  budgetExplicit: boolean;
  lens?: GraphTaskLensId;
  maxHops?: number;
  explainRanking: boolean;
  pathMode?: GraphPathMode;
  queryMode?: GraphQueryIntentMode;
  unscopedMode?: string;
  scanPolicy: ScanPolicy;
}

const GRAPH_PATH_MODES = new Set<GraphPathMode>(["semantic", "balanced", "structural"]);

const DEFAULT_GRAPH_CLI_BUDGET = 40;

const GRAPH_TASK_LENS_IDS = new Set(GRAPH_TASK_LENS_DEFINITIONS.map((definition) => definition.id));

export interface LoadedWorkspaceGraph {
  workspaceRoot: string;
  graph: UnifiedCodeGraph;
  kernelProfile?: WorkspaceKernelProfile;
  fromCache: boolean;
  scanPolicy?: ScanPolicy;
  scanPolicyFingerprint?: string;
  scanPolicyDiagnostics?: ScanPolicyDiagnostics;
  /** Why the saved graph was or was not reused (for example changed, missing or incomplete input evidence). */
  cacheReasons?: string[];
}

/**
 * npm run on Windows routes through cmd.exe, which can leave caret escape
 * markers in argv when PowerShell passes quoted strings (e.g. "^MainViewModel^ playback^").
 */
function stripGraphCliCaretMarkers(value: string) {
  return value
    .replace(/\^([^\s^]+)\^/g, "$1")
    .replace(/(^|\s)\^+/g, "$1")
    .replace(/\^+(?=\s|$)/g, "");
}

export function normalizeGraphCliText(value: string) {
  return stripGraphCliCaretMarkers(value).replace(/\s+/g, " ").trim();
}

export function joinGraphCliPositionals(positionals: string[]) {
  return normalizeGraphCliText(positionals.join(" "));
}

export function normalizeGraphCliArg(value: string) {
  return normalizeGraphCliText(value);
}

/**
 * Normalizes user-supplied workspace paths from npm/cmd/PowerShell argv without
 * mangling drive letters, UNC roots, or interior spaces (including repeated spaces).
 *
 * Rejects JavaScript coercion sentinels (`undefined` / `null`) so a missing CLI
 * value that was stringified into argv cannot become a relative workspace path
 * like `<cwd>/undefined` (Slice 3B final correction).
 */
export function normalizeWorkspaceCliPath(value: string) {
  if (value === undefined || value === null) {
    throw new Error(
      "Workspace path is missing (received JavaScript undefined/null). Pass --workspace with a real directory."
    );
  }
  let normalized = stripGraphCliCaretMarkers(String(value)).trim();
  while (
    (normalized.startsWith('"') && normalized.endsWith('"'))
    || (normalized.startsWith("'") && normalized.endsWith("'"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }
  if (!normalized) {
    throw new Error("Workspace path is empty.");
  }
  // Literal tokens produced by String(undefined)/String(null) in argv arrays.
  if (/^(undefined|null)$/i.test(normalized)) {
    throw new Error(
      `Invalid workspace path '${normalized}': this is not a valid directory (likely a missing --workspace value was coerced to a string).`
    );
  }
  return normalized;
}

export function readGraphWorkspaceCliValue(argv: string[], index: number) {
  return normalizeWorkspaceCliPath(readRequiredCliValue(argv, index, "--workspace"));
}

export function parseGraphWorkspaceArgv(argv: string[], command?: GraphWorkspaceCliCommand) {
  const policyParse = parseScanPolicyFromArgv(argv);
  if (policyParse.errors.length > 0) {
    throw new Error(policyParse.errors[0]);
  }
  const options: GraphWorkspaceCliOptions = {
    json: false,
    suggest: false,
    refresh: false,
    dfs: false,
    budget: DEFAULT_GRAPH_CLI_BUDGET,
    budgetExplicit: false,
    explainRanking: false,
    scanPolicy: policyParse.policy,
  };
  const positionals: string[] = [];
  const restArgv = policyParse.restArgv;

  for (let index = 0; index < restArgv.length; index += 1) {
    const arg = restArgv[index];
    if (arg === "--workspace") {
      options.workspace = readGraphWorkspaceCliValue(restArgv, index);
      index += 1;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--suggest") {
      options.suggest = true;
    } else if (arg === "--refresh") {
      options.refresh = true;
    } else if (arg === "--dfs") {
      options.dfs = true;
    } else if (arg === "--budget") {
      const value = readRequiredCliValue(restArgv, index, "--budget");
      if (command === "context") {
        // A context budget is an exact character limit: whole decimal digits only, positive and safe.
        const parsed = /^[1-9][0-9]*$/.test(value) ? Number(value) : Number.NaN;
        if (!Number.isSafeInteger(parsed)) {
          throw new Error(`--budget requires a positive whole number of characters (1 to ${Number.MAX_SAFE_INTEGER}); received '${value.slice(0, 40)}'.`);
        }
        options.budget = parsed;
      } else {
        const parsed = Number.parseInt(value, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error("--budget requires a positive integer.");
        }
        options.budget = parsed;
      }
      options.budgetExplicit = true;
      index += 1;
    } else if (arg === "--lens") {
      const value = readRequiredCliValue(restArgv, index, "--lens");
      if (!GRAPH_TASK_LENS_IDS.has(value as GraphTaskLensId)) {
        throw new Error(`Unknown graph lens '${value}'.`);
      }
      options.lens = value as GraphTaskLensId;
      index += 1;
    } else if (arg === "--max-hops") {
      const value = readRequiredCliValue(restArgv, index, "--max-hops");
      const parsed = Number.parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--max-hops requires a positive integer.");
      }
      options.maxHops = parsed;
      index += 1;
    } else if (arg === "--explain-ranking") {
      options.explainRanking = true;
    } else if (arg === "--mode") {
      const value = readRequiredCliValue(restArgv, index, "--mode");
      if (command === "query" || command === "context") {
        options.queryMode = parseGraphQueryIntentMode(value);
      } else if (command === "path") {
        if (!GRAPH_PATH_MODES.has(value as GraphPathMode)) {
          throw new Error(`Unknown graph path mode '${value}'. Expected semantic, balanced, or structural.`);
        }
        options.pathMode = value as GraphPathMode;
      } else {
        try {
          options.queryMode = parseGraphQueryIntentMode(value);
        } catch {
          options.unscopedMode = value;
        }
      }
      index += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown graph option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return { options, positionals };
}

export function collectIgnoredGraphCliOptions(
  command: GraphWorkspaceCliCommand,
  options: GraphWorkspaceCliOptions
) {
  const warnings: string[] = [];
  if (command !== "path") {
    if (options.maxHops !== undefined) {
      warnings.push("--max-hops is only used by graph:path; ignoring.");
    }
    if (options.explainRanking) {
      warnings.push("--explain-ranking is only used by graph:path; ignoring.");
    }
    if (options.pathMode) {
      warnings.push("--mode semantic|balanced|structural is only used by graph:path; ignoring.");
    }
  }
  if (command !== "query" && command !== "context") {
    if (options.queryMode) {
      warnings.push("--mode code|docs|balanced is only used by graph:query; ignoring.");
    }
  }
  if (command !== "query" && command !== "context" && command !== "path" && options.unscopedMode) {
    warnings.push("--mode is only used by graph:query and graph:path; ignoring.");
  }
  if (command !== "query" && command !== "context") {
    if (options.dfs) {
      warnings.push("--dfs is only used by graph:query; ignoring.");
    }
    if (options.budget !== DEFAULT_GRAPH_CLI_BUDGET) {
      warnings.push("--budget is only used by graph:query; ignoring.");
    }
  }
  if (command !== "query" && command !== "context" && command !== "path" && command !== "lens" && options.lens) {
    warnings.push("--lens is only used by graph:query, graph:path, and graph:lens; ignoring.");
  }
  if (command !== "docs-check" && options.suggest) {
    warnings.push("--suggest is only used by graph:docs:check; ignoring.");
  }
  return warnings;
}

export function warnIgnoredGraphCliOptions(
  command: GraphWorkspaceCliCommand,
  options: GraphWorkspaceCliOptions
) {
  for (const warning of collectIgnoredGraphCliOptions(command, options)) {
    console.warn(warning);
  }
}

async function pathExists(directoryPath: string) {
  try {
    const stat = await fs.stat(directoryPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(filePath: string) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function assertValidUnifiedGraph(graph: UnifiedCodeGraph, workspaceRoot: string) {
  if (graph.schemaVersion !== CODE_GRAPH_SCHEMA_VERSION) {
    throw new Error(`Unsupported graph schema version: ${graph.schemaVersion}`);
  }
  if (path.resolve(graph.workspaceRoot) !== path.resolve(workspaceRoot)) {
    throw new Error("Cached graph.json workspace root does not match --workspace.");
  }
}

export function resolveGraphArtifactPath(workspaceRoot: string, relativePath: string) {
  const root = path.resolve(workspaceRoot);
  const candidate = path.resolve(root, relativePath);
  if (!isPathInsideRoot(root, candidate)) {
    throw new Error(`Graph artifact path must stay inside workspace root: ${relativePath}`);
  }
  return candidate;
}

export async function loadWorkspaceUnifiedGraph(
  workspaceRoot: string,
  options: {
    refresh?: boolean;
    scanPolicy?: ScanPolicy;
    /** Coverage diagnostics for this request, not part of the saved graph's indexing policy. */
    requestedCoverage?: ScanPolicy["requestedCoverage"];
    readFingerprints?: typeof collectWorkspaceFileFingerprints;
  } = {}
): Promise<LoadedWorkspaceGraph> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const scanPolicy = options.scanPolicy ?? createDefaultScanPolicy();
  const requestedFingerprint = fingerprintScanPolicy(scanPolicy);
  if (!(await pathExists(resolvedRoot))) {
    throw new Error(`Workspace path does not exist or is not a directory: ${resolvedRoot}`);
  }

  const cachedGraphPath = resolveGraphArtifactPath(resolvedRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_JSON_FILE_NAME));
  const cachedManifestPath = resolveGraphArtifactPath(resolvedRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_MANIFEST_FILE_NAME));
  const cacheReasons: string[] = [];
  if (options.refresh) {
    cacheReasons.push("Forced rescan via --refresh.");
  } else if (!(await fileExists(cachedGraphPath))) {
    cacheReasons.push("No cached graph.json found.");
  } else {
    const cached = JSON.parse(await fs.readFile(cachedGraphPath, "utf8")) as UnifiedCodeGraph & {
      metadata?: Record<string, unknown>;
      scanPolicyFingerprint?: string;
      scanPolicy?: ScanPolicy;
    };
    assertValidUnifiedGraph(cached, resolvedRoot);
    let cachedFingerprint =
      typeof cached.scanPolicyFingerprint === "string"
        ? cached.scanPolicyFingerprint
        : typeof cached.metadata?.scanPolicyFingerprint === "string"
          ? cached.metadata.scanPolicyFingerprint
          : undefined;
    let cachedSchema =
      typeof cached.scanPolicy?.schemaVersion === "string"
        ? cached.scanPolicy.schemaVersion
        : typeof cached.metadata?.scanPolicySchemaVersion === "string"
          ? String(cached.metadata.scanPolicySchemaVersion)
          : undefined;
    const manifestRead = await readCachedGraphManifest(cachedManifestPath);
    const manifest = manifestRead.manifest;
    const evidenceProblem = !Array.isArray(cached.nodes) || !Array.isArray(cached.edges)
      ? "Cached graph.json is malformed (nodes/edges are not lists)."
      : manifestRead.problem ?? (manifest ? cachedManifestMismatch(cached, manifest, resolvedRoot) : undefined);
    if (manifest && !evidenceProblem) {
      cachedFingerprint = cachedFingerprint ?? manifest.scanPolicyFingerprint;
      cachedSchema = cachedSchema ?? manifest.scanPolicySchemaVersion;
    }
    // Fail-safe (Slice 3B correction): missing fingerprint/schema is always stale.
    // Old caches were often built under dockerignore-on defaults; never reuse them.
    // Caches from another scanner/ignore version are not reused either: e.g. graphs built before
    // ignore engine 1.3 may contain the generated root GRAPH_REPORT.md. They are rescanned in
    // memory (never deleted); the next export/update rewrites them.
    const policyMatches = Boolean(
      cachedFingerprint
      && cachedSchema
      && cachedFingerprint === requestedFingerprint
      && cachedSchema === SCAN_POLICY_SCHEMA_VERSION
      && manifest?.incrementalToolVersion === GRAPH_INCREMENTAL_TOOL_VERSION
    );
    if (evidenceProblem) {
      cacheReasons.push(evidenceProblem);
    } else if (!policyMatches) {
      cacheReasons.push("Cached graph scan policy or scanner/ignore tool version does not match this request.");
    } else {
      // Serve the saved graph only when its recorded inputs verifiably match the current ones.
      // Unknown, incomplete or changed evidence falls through to the in-memory rescan below.
      const reuse = await evaluateCachedGraphReuse(resolvedRoot, {
        cachedGraph: cached, manifest: manifest!, scanPolicy, readFingerprints: options.readFingerprints,
      });
      if (reuse.reusable) {
        return {
          workspaceRoot: resolvedRoot,
          graph: cached,
          fromCache: true,
          scanPolicy: cached.scanPolicy ?? scanPolicy,
          scanPolicyFingerprint: cachedFingerprint,
          cacheReasons: reuse.reasons,
        };
      }
      cacheReasons.push(...reuse.reasons);
    }
  }

  // Read-only fallback: the fresh graph is returned in memory; saved artifacts are never rewritten
  // here (graph:export / graph:update refresh them). A scan failure propagates.
  const scanResult = await runKernelWorkspaceScan(resolvedRoot, {
    scanPolicy: options.requestedCoverage ? { ...scanPolicy, requestedCoverage: options.requestedCoverage } : scanPolicy,
  });
  return {
    workspaceRoot: resolvedRoot,
    graph: scanResult.unifiedGraph,
    kernelProfile: scanResult.kernelProfile,
    fromCache: false,
    scanPolicy: scanResult.scanPolicy,
    scanPolicyFingerprint: scanResult.scanPolicyFingerprint,
    scanPolicyDiagnostics: scanResult.scanPolicyDiagnostics,
    cacheReasons,
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** The saved manifest, or why it cannot describe the cached graph's inputs (missing, unparseable, malformed). */
async function readCachedGraphManifest(
  manifestPath: string
): Promise<{ manifest?: GraphIncrementalManifest; problem?: string }> {
  if (!(await fileExists(manifestPath))) {
    return { problem: "No graph-manifest.json found; the cached graph's inputs cannot be verified." };
  }
  let value: unknown;
  try {
    value = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch {
    return { problem: "graph-manifest.json is unreadable or not valid JSON; the cached graph's inputs cannot be verified." };
  }
  const candidate = value as Partial<GraphIncrementalManifest> | null;
  const wellFormed = Boolean(candidate)
    && typeof candidate === "object"
    && typeof candidate!.schemaVersion === "string"
    && typeof candidate!.graphSchemaVersion === "string"
    && typeof candidate!.workspaceRoot === "string"
    && typeof candidate!.generatedAt === "string"
    && typeof candidate!.ignoreRuleFingerprint === "string"
    && isStringArray(candidate!.activeScannerIds)
    && Array.isArray(candidate!.files)
    && candidate!.files.every((file) => Boolean(file) && typeof file === "object"
      && typeof file.path === "string" && typeof file.contentHash === "string");
  return wellFormed
    ? { manifest: candidate as GraphIncrementalManifest }
    : { problem: "graph-manifest.json is malformed; the cached graph's inputs cannot be verified." };
}

/**
 * Ordinary pairing check between graph.json and graph-manifest.json (both are written together by
 * export/update). This detects mismatched or mixed artifacts; it is not a cryptographic binding.
 */
function cachedManifestMismatch(graph: UnifiedCodeGraph, manifest: GraphIncrementalManifest, workspaceRoot: string) {
  if (path.resolve(manifest.workspaceRoot) !== path.resolve(workspaceRoot)) {
    return "graph-manifest.json describes a different workspace root; the cached graph's inputs cannot be verified.";
  }
  if (manifest.graphSchemaVersion !== graph.schemaVersion || manifest.generatedAt !== graph.generatedAt) {
    return "graph-manifest.json does not describe this graph.json (schema or generation differs); the cached graph's inputs cannot be verified.";
  }
  return undefined;
}

export function requireWorkspaceOption(workspace?: string) {
  if (workspace === undefined || workspace === null || !String(workspace).trim()) {
    throw new Error('Graph commands require --workspace "<absolute path>".');
  }
  const normalized = normalizeWorkspaceCliPath(workspace);
  const resolved = path.resolve(normalized);
  // Fail before scan/export so we never mkdir a coerced path like <cwd>/undefined.
  let stat: fsSync.Stats;
  try {
    stat = fsSync.statSync(resolved);
  } catch {
    throw new Error(`Workspace path does not exist or is not a directory: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Workspace path does not exist or is not a directory: ${resolved}`);
  }
  return resolved;
}

export async function readHandoffFreshness(
  workspaceRoot: string,
  graphGeneratedAt: string,
  handoffRelativePath = GRAPH_HANDOFF_FILE_NAME,
  readFingerprints?: typeof collectWorkspaceFileFingerprints
): Promise<GraphHandoffFreshnessResult> {
  // Validate containment exactly as before; freshness itself is content-based (see handoffFreshness.ts):
  // it never depends on graphGeneratedAt or file timestamps.
  resolveGraphArtifactPath(workspaceRoot, handoffRelativePath);
  return evaluateHandoffContentFreshness(workspaceRoot, {
    graphGeneratedAt,
    handoffPath: handoffRelativePath,
    readFingerprints,
  });
}

export async function readPreviousSymbolCount(workspaceRoot: string): Promise<number | undefined> {
  const cachedGraphPath = resolveGraphArtifactPath(workspaceRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_JSON_FILE_NAME));
  try {
    const cached = JSON.parse(await fs.readFile(cachedGraphPath, "utf8")) as UnifiedCodeGraph;
    return cached.nodes.filter((node) => node.kind === "symbol").length;
  } catch {
    return undefined;
  }
}

export async function tryLoadCachedGraphManifest(workspaceRoot: string): Promise<GraphIncrementalManifest | undefined> {
  const manifestPath = resolveGraphArtifactPath(workspaceRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_MANIFEST_FILE_NAME));
  if (!(await fileExists(manifestPath))) return undefined;
  try {
    return JSON.parse(await fs.readFile(manifestPath, "utf8")) as GraphIncrementalManifest;
  } catch {
    return undefined;
  }
}

export async function tryLoadCachedWorkspaceGraph(workspaceRoot: string): Promise<UnifiedCodeGraph | undefined> {
  const cachedGraphPath = resolveGraphArtifactPath(workspaceRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_JSON_FILE_NAME));
  if (!(await fileExists(cachedGraphPath))) return undefined;
  try {
    const cached = JSON.parse(await fs.readFile(cachedGraphPath, "utf8")) as UnifiedCodeGraph;
    assertValidUnifiedGraph(cached, workspaceRoot);
    return cached;
  } catch {
    return undefined;
  }
}

export async function resolveWorkspaceCodeContext(workspaceRoot: string) {
  const codeGraph = await tryLoadCachedWorkspaceGraph(workspaceRoot);
  if (!codeGraph) return undefined;
  const handoffFreshness = await readHandoffFreshness(workspaceRoot, codeGraph.generatedAt);
  return { codeGraph, handoffFreshness };
}
