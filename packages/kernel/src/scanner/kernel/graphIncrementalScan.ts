import path from "path";
import type { GraphIncrementalManifest, GraphUpdatePlan, UnifiedCodeGraph, WorkspaceKernelProfile } from "@openagentgraph/shared";
import type { GraphWorkflowTimingCollector } from "@openagentgraph/shared";
import {
  buildGraphIncrementalManifest,
  buildGraphInputCoverage,
  mergeUnifiedGraphUpdate,
  planGraphIncrementalUpdate,
  removeUnifiedGraphPaths,
  type GraphInputCoverage,
} from "@openagentgraph/shared/graphIncremental";
import { scanWorkspaceRelativePaths } from "../codeScanner.js";
import { IGNORE_ENGINE_VERSION } from "./ignoreEngine.js";
import { collectWorkspaceFileFingerprints } from "./graphFingerprints.js";
import { SCAN_KERNEL_VERSION, runKernelWorkspaceScan } from "./scanKernel.js";
import { SCANNER_REGISTRY_VERSION } from "./scannerRegistry.js";
import { buildUnifiedCodeGraph } from "./unifiedGraph.js";
import { detectWorkspaceKernelProfile } from "./workspaceDetection.js";
import { IgnoreEngine } from "./ignoreEngine.js";
import {
  createDefaultScanPolicy,
  fingerprintScanPolicy,
  SCAN_POLICY_SCHEMA_VERSION,
  type ScanPolicy,
} from "../../scanPolicy.js";

/**
 * Update-algorithm revision. Part of the tool version so manifests, direct-read cache reuse and report bindings from an
 * earlier generation are rejected even when every input byte is unchanged. Revision 2: JS/TS workspaces always take the
 * full-scan path on change (graphs written by the earlier partial JS/TS update can be missing relationships).
 */
const GRAPH_UPDATE_ALGORITHM_REVISION = "update-r2-jsts-full";

export const GRAPH_INCREMENTAL_TOOL_VERSION = `${SCAN_KERNEL_VERSION}+${SCANNER_REGISTRY_VERSION}+${IGNORE_ENGINE_VERSION}+${GRAPH_UPDATE_ALGORITHM_REVISION}`;

export interface GraphWorkspaceUpdateResult {
  plan: GraphUpdatePlan;
  graph: UnifiedCodeGraph;
  kernelProfile: WorkspaceKernelProfile;
  manifest: GraphIncrementalManifest;
  fingerprints: Awaited<ReturnType<typeof collectWorkspaceFileFingerprints>>["files"];
  /**
   * The complete input evidence captured before this update scanned anything (files, ignore rules, configuration
   * inputs, coverage gaps). A report written for this update must be bound to this, never to later hashes.
   */
  inputEvidence: Awaited<ReturnType<typeof collectWorkspaceFileFingerprints>>;
  /** The scan policy this update actually used (the caller's, or the default). */
  scanPolicy: ScanPolicy;
  durationMs: number;
  dryRun: boolean;
}

/**
 * Input coverage for a manifest, from fingerprints taken before the scan that produced the graph.
 * `limitations` marks evidence that cannot describe that scan's inputs (it is then never reused).
 */
export function inputCoverageFromFingerprints(
  fingerprints: Awaited<ReturnType<typeof collectWorkspaceFileFingerprints>>,
  limitations: string[] = []
): GraphInputCoverage {
  return buildGraphInputCoverage({
    complete: fingerprints.complete,
    configInputs: fingerprints.configInputs,
    unreadablePaths: fingerprints.unreadablePaths,
    uncoveredInputs: fingerprints.uncoveredInputs,
    limitations,
  });
}

function incompleteCoverageNote(coverage: GraphInputCoverage) {
  if (coverage.complete) return undefined;
  const gaps = [
    ...(coverage.unreadablePaths.length > 0 ? [`${coverage.unreadablePaths.length} unreadable`] : []),
    ...(coverage.uncoveredInputs.length > 0 ? [`${coverage.uncoveredInputs.length} outside the workspace or scan policy`] : []),
    ...coverage.limitations,
  ].join("; ");
  return `Input coverage incomplete (${gaps || "not complete"}): this graph's inputs are recorded as unverified, so the next update rebuilds it instead of reusing it.`;
}

function extensionCountsFromFingerprints(files: Array<{ path: string }>) {
  const counts = new Map<string, number>();
  for (const file of files) {
    const extension = path.extname(file.path).toLowerCase() || "(none)";
    counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  return counts;
}

async function detectCurrentKernelProfile(
  workspaceRoot: string,
  files: Array<{ path: string }>,
  scanPolicy: ScanPolicy
) {
  const ignoreEngine = await IgnoreEngine.load(workspaceRoot, { sources: scanPolicy.ignoreSources });
  return detectWorkspaceKernelProfile(workspaceRoot, {
    ignoreEngine,
    ignoreRules: ignoreEngine.rules,
    sourceExtensionCounts: extensionCountsFromFingerprints(files),
    skippedCountsByReason: new Map(),
  });
}

function buildPartialUnifiedGraph(input: {
  workspaceRoot: string;
  kernelProfile: WorkspaceKernelProfile;
  partialScan: Awaited<ReturnType<typeof scanWorkspaceRelativePaths>>;
  diagnostics: string[];
}) {
  return buildUnifiedCodeGraph({
    workspaceRoot: input.workspaceRoot,
    generatedAt: input.partialScan.scannedAt,
    projection: {
      schemaVersion: "1",
      productGraphId: "graph-update-partial",
      nodes: input.partialScan.nodes.map((node) => ({
        ...node,
        incomingEdgeIds: [],
        outgoingEdgeIds: [],
        blockedByNodeIds: [],
      })),
      edges: input.partialScan.edges,
      events: [],
      summary: {
        nodeCount: input.partialScan.nodes.length,
        edgeCount: input.partialScan.edges.length,
        nodesByKind: {},
        edgesByKind: {},
        unresolvedOpenQuestionCount: 0,
        blockedTaskCount: 0,
      },
    },
    kernelProfile: input.kernelProfile,
    diagnostics: input.diagnostics,
  });
}

export async function runGraphWorkspaceUpdate(
  workspaceRoot: string,
  input: {
    cachedGraph?: UnifiedCodeGraph;
    manifest?: GraphIncrementalManifest;
    refresh?: boolean;
    dryRun?: boolean;
    workflowTiming?: GraphWorkflowTimingCollector;
    scanPolicy?: ScanPolicy;
  } = {}
): Promise<GraphWorkspaceUpdateResult> {
  const startedAt = Date.now();
  const resolvedRoot = path.resolve(workspaceRoot);
  const scanPolicy = input.scanPolicy ?? createDefaultScanPolicy();
  const policyFingerprint = fingerprintScanPolicy(scanPolicy);
  const fingerprintResult = input.workflowTiming
    ? await input.workflowTiming.measure("fingerprint_cache_load", () =>
      collectWorkspaceFileFingerprints(resolvedRoot, { scanPolicy })
    )
    : await collectWorkspaceFileFingerprints(resolvedRoot, { scanPolicy });
  const kernelProfile = await detectCurrentKernelProfile(resolvedRoot, fingerprintResult.files, scanPolicy);
  // Captured before any scan below, so it describes the inputs of whatever graph this update produces.
  const inputCoverage = inputCoverageFromFingerprints(fingerprintResult);
  const plan = planGraphIncrementalUpdate({
    cachedGraph: input.cachedGraph,
    manifest: input.manifest,
    currentFingerprints: fingerprintResult.files,
    kernelProfile,
    incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
    ignoreRuleFingerprint: fingerprintResult.ignoreRuleFingerprint,
    forceFull: input.refresh,
    scanPolicyFingerprint: policyFingerprint,
    scanPolicySchemaVersion: SCAN_POLICY_SCHEMA_VERSION,
    currentInputCoverage: inputCoverage,
  });

  if (plan.mode === "noop" && input.cachedGraph) {
    // Noop requires identical, complete coverage, so this records the same evidence as the cache.
    const manifest = buildGraphIncrementalManifest({
      graph: input.cachedGraph,
      kernelProfile,
      incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
      ignoreRuleFingerprint: fingerprintResult.ignoreRuleFingerprint,
      files: fingerprintResult.files,
      scanPolicyFingerprint: policyFingerprint,
      scanPolicySchemaVersion: SCAN_POLICY_SCHEMA_VERSION,
      inputCoverage,
    });
    return {
      plan,
      graph: input.cachedGraph,
      kernelProfile,
      manifest,
      fingerprints: fingerprintResult.files,
      inputEvidence: fingerprintResult,
      scanPolicy,
      durationMs: Date.now() - startedAt,
      dryRun: Boolean(input.dryRun),
    };
  }

  if (plan.mode === "full" || !input.cachedGraph) {
    const scanResult = await runKernelWorkspaceScan(resolvedRoot, {
      workflowTiming: input.workflowTiming,
      scanPolicy,
    });
    const manifest = buildGraphIncrementalManifest({
      graph: scanResult.unifiedGraph,
      kernelProfile: scanResult.kernelProfile,
      incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
      ignoreRuleFingerprint: fingerprintResult.ignoreRuleFingerprint,
      files: fingerprintResult.files,
      scanPolicyFingerprint: policyFingerprint,
      scanPolicySchemaVersion: SCAN_POLICY_SCHEMA_VERSION,
      inputCoverage,
    });
    // A full scan still produces a useful graph, but never manufactures complete evidence.
    const coverageNote = incompleteCoverageNote(inputCoverage);
    const fullPlan = plan.mode === "full" ? plan : { ...plan, mode: "full" as const, reasons: [...plan.reasons, "No cached graph available."] };
    return {
      plan: coverageNote ? { ...fullPlan, reasons: [...fullPlan.reasons, coverageNote] } : fullPlan,
      graph: coverageNote
        ? { ...scanResult.unifiedGraph, diagnostics: [...scanResult.unifiedGraph.diagnostics, coverageNote] }
        : scanResult.unifiedGraph,
      kernelProfile: scanResult.kernelProfile,
      manifest,
      fingerprints: fingerprintResult.files,
      inputEvidence: fingerprintResult,
      scanPolicy,
      durationMs: Date.now() - startedAt,
      dryRun: Boolean(input.dryRun),
    };
  }

  const stripPaths = plan.stripPaths.length > 0 ? plan.stripPaths : [...plan.changed, ...plan.deleted];
  let mergedGraph = removeUnifiedGraphPaths(input.cachedGraph, stripPaths);
  const diagnostics = [
    `Incremental update touched ${plan.scanPaths.length} file(s); stripped ${stripPaths.length}; removed ${plan.deleted.length}.`,
    ...(plan.neighborPaths.length > 0
      ? [`Dependency neighborhood refresh: ${plan.neighborPaths.join(", ")}.`]
      : []),
  ];

  if (plan.scanPaths.length > 0) {
    const partialScan = await scanWorkspaceRelativePaths({
      workspaceRoot: resolvedRoot,
      relativePaths: plan.scanPaths,
    });
    const partialGraph = buildPartialUnifiedGraph({
      workspaceRoot: resolvedRoot,
      kernelProfile,
      partialScan,
      diagnostics: [...diagnostics, ...partialScan.summary.diagnostics],
    });
    mergedGraph = mergeUnifiedGraphUpdate({
      base: mergedGraph,
      partial: partialGraph,
      removedPaths: plan.scanPaths,
      generatedAt: partialScan.scannedAt,
      diagnostics: partialGraph.diagnostics,
    });
  } else {
    mergedGraph = {
      ...mergedGraph,
      generatedAt: new Date().toISOString(),
      diagnostics: [...mergedGraph.diagnostics, ...diagnostics],
    };
  }

  // Incremental requires identical, complete coverage, so the merged graph keeps that evidence.
  const manifest = buildGraphIncrementalManifest({
    graph: mergedGraph,
    kernelProfile,
    incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
    ignoreRuleFingerprint: fingerprintResult.ignoreRuleFingerprint,
    files: fingerprintResult.files,
    scanPolicyFingerprint: policyFingerprint,
    scanPolicySchemaVersion: SCAN_POLICY_SCHEMA_VERSION,
    inputCoverage,
  });

  return {
    plan,
    graph: mergedGraph,
    kernelProfile,
    manifest,
    fingerprints: fingerprintResult.files,
    inputEvidence: fingerprintResult,
    scanPolicy,
    durationMs: Date.now() - startedAt,
    dryRun: Boolean(input.dryRun),
  };
}

function listPaths(label: string, paths: string[]) {
  if (paths.length === 0) return [];
  const listed = paths.slice(0, 5).join(", ");
  return [`${paths.length} ${label} (${listed}${paths.length > 5 ? `, and ${paths.length - 5} more` : ""})`];
}

/**
 * Whether a saved graph/manifest pair may be served unchanged for the current workspace inputs.
 * Read-only: it fingerprints the current inputs and asks the incremental planner, so the graph is
 * reusable exactly when an update would be a noop (same indexed files and content, ignore rules,
 * tool and policy versions, scanner profile, and complete, unchanged configuration coverage).
 * It never scans, updates, or writes artifacts; any other outcome means "do not reuse".
 */
export async function evaluateCachedGraphReuse(
  workspaceRoot: string,
  input: {
    cachedGraph: UnifiedCodeGraph;
    manifest: GraphIncrementalManifest;
    scanPolicy: ScanPolicy;
    readFingerprints?: typeof collectWorkspaceFileFingerprints;
  }
): Promise<{ reusable: boolean; reasons: string[] }> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const fingerprintResult = await (input.readFingerprints ?? collectWorkspaceFileFingerprints)(
    resolvedRoot, { scanPolicy: input.scanPolicy }
  );
  const kernelProfile = await detectCurrentKernelProfile(resolvedRoot, fingerprintResult.files, input.scanPolicy);
  const plan = planGraphIncrementalUpdate({
    cachedGraph: input.cachedGraph,
    manifest: input.manifest,
    currentFingerprints: fingerprintResult.files,
    kernelProfile,
    incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
    ignoreRuleFingerprint: fingerprintResult.ignoreRuleFingerprint,
    scanPolicyFingerprint: fingerprintScanPolicy(input.scanPolicy),
    scanPolicySchemaVersion: SCAN_POLICY_SCHEMA_VERSION,
    currentInputCoverage: inputCoverageFromFingerprints(fingerprintResult),
  });
  if (plan.mode === "noop") {
    return { reusable: true, reasons: ["Cached graph inputs match the current workspace."] };
  }
  const changes = [
    ...listPaths("added", plan.added),
    ...listPaths("changed", plan.changed),
    ...listPaths("deleted", plan.deleted),
  ];
  return {
    reusable: false,
    reasons: changes.length > 0
      ? [`Workspace files changed since the cached graph: ${changes.join("; ")}.`]
      : plan.reasons,
  };
}
