import {
  buildAgentHarnessReport,
  buildAgenticSdlcScorecard,
  buildVerificationMap,
  evaluateContextNoise,
  evaluateGraphSpecQuality,
  evaluateOagFusionChecks,
  summarizeAgenticSdlcScorecardHuman,
  summarizeDocLinkHygiene,
  summarizeEcosystemSupportForAgents,
  summarizeGraphContextNoiseHuman,
  summarizeHarnessImprovementProposalsHuman,
} from "@openagentgraph/shared";
import {
  buildHarnessContextNoiseDiagnostics,
  loadHarnessWorkspaceMetadata,
} from "./graphHarnessMetadata.js";
import { buildWorkspaceHarnessImprovementProposals } from "./graphHarnessSnapshot.js";
import { applyProductGraphCliDataDir, readRequiredCliValue } from "./productGraphDataDir.js";
import {
  loadWorkspaceUnifiedGraph,
  parseGraphWorkspaceArgv,
  readHandoffFreshness,
  readPreviousSymbolCount,
  requireWorkspaceOption,
  warnIgnoredGraphCliOptions,
} from "./graphWorkspace.js";
import { detectWorkspaceKernelProfile } from "../scanner/kernel/workspaceDetection.js";
import {
  renderEcosystemScannerHealthMarkdown,
  renderEcosystemSupportMatrixMarkdown,
} from "@openagentgraph/shared";

type GraphCheckMode = "hard" | "warn";

export type GraphCheckStatus =
  | "graph_check_passed"
  | "graph_check_failed"
  | "graph_check_needs_attention";

export type GraphCheckFailingComponent = "fusion" | "harness";

/**
 * Slice 5B honest graph:check outcome.
 * Top-level `ok` is the combined gate; fusion/harness remain separately visible.
 */
export interface GraphCheckOutcome {
  status: GraphCheckStatus;
  ok: boolean;
  fusionOk: boolean;
  harnessOk: boolean;
  failingComponents: GraphCheckFailingComponent[];
  reasonCodes: string[];
  /** Human final line token (never PASS when ok is false). */
  resultLabel: "PASS" | "FAIL" | "NEEDS ATTENTION";
}

export function resolveGraphCheckOutcome(input: {
  fusionOk: boolean;
  harnessOk: boolean;
}): GraphCheckOutcome {
  const fusionOk = Boolean(input.fusionOk);
  const harnessOk = Boolean(input.harnessOk);
  const failingComponents: GraphCheckFailingComponent[] = [];
  const reasonCodes: string[] = [];

  if (!fusionOk) {
    failingComponents.push("fusion");
    reasonCodes.push("fusion_failed");
  }
  if (!harnessOk) {
    failingComponents.push("harness");
    reasonCodes.push("harness_not_ready");
  }

  if (!fusionOk) {
    return {
      status: "graph_check_failed",
      ok: false,
      fusionOk,
      harnessOk,
      failingComponents,
      reasonCodes,
      resultLabel: "FAIL",
    };
  }

  if (!harnessOk) {
    return {
      status: "graph_check_needs_attention",
      ok: false,
      fusionOk,
      harnessOk,
      failingComponents,
      reasonCodes,
      resultLabel: "NEEDS ATTENTION",
    };
  }

  return {
    status: "graph_check_passed",
    ok: true,
    fusionOk,
    harnessOk,
    failingComponents: [],
    reasonCodes: [],
    resultLabel: "PASS",
  };
}

interface GraphCheckCliOptions {
  mode: GraphCheckMode;
  productGraphId?: string;
  dataDir?: string;
}

function stripGraphCheckOnlyFlags(argv: string[]) {
  const stripped: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--mode" || arg === "--product-graph-id" || arg === "--data-dir") {
      index += 1;
      continue;
    }
    stripped.push(arg);
  }
  return stripped;
}

function parseGraphCheckArgv(argv: string[]) {
  const checkOptions: GraphCheckCliOptions = { mode: "hard" };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--mode") {
      const mode = argv[index + 1];
      if (mode !== "hard" && mode !== "warn") {
        throw new Error("--mode must be hard or warn.");
      }
      checkOptions.mode = mode;
      index += 1;
    } else if (arg === "--product-graph-id") {
      checkOptions.productGraphId = readRequiredCliValue(argv, index, "--product-graph-id");
      index += 1;
    } else if (arg === "--data-dir") {
      checkOptions.dataDir = readRequiredCliValue(argv, index, "--data-dir");
      index += 1;
    }
  }

  const parsed = parseGraphWorkspaceArgv(stripGraphCheckOnlyFlags(argv));
  if (parsed.positionals.length > 0) {
    throw new Error(`Unknown graph:check arguments: ${parsed.positionals.join(" ")}`);
  }

  return { graphOptions: parsed.options, checkOptions };
}

export type GraphCheckRuntimeOptions = {
  loadProductGraphProjection?: (
    productGraphId: string,
    opts: { dataDir?: string }
  ) => Promise<import("@openagentgraph/shared").ProductGraphProjection | undefined>;
};

export const GRAPH_CHECK_PRODUCT_GRAPH_CAPABILITY_ERROR =
  "graph:check --product-graph-id is not supported by the offline public CLI (no SQLite/Product Graph runtime). " +
  "Use the monorepo backend entry: npm run graph:check -- --workspace \"<path>\" --product-graph-id <id> " +
  "(or node packages/backend/dist/cli/graphCheck.js …).";

export async function runGraphCheckCli(
  argv = process.argv.slice(2),
  options: GraphCheckRuntimeOptions = {}
) {
  const { graphOptions, checkOptions } = parseGraphCheckArgv(argv);
  // Fail before any workspace scan when Product Graph is requested without a backend loader.
  if (checkOptions.productGraphId && !options.loadProductGraphProjection) {
    throw new Error(GRAPH_CHECK_PRODUCT_GRAPH_CAPABILITY_ERROR);
  }
  if (!graphOptions.json) warnIgnoredGraphCliOptions("check", graphOptions);
  const workspaceRoot = requireWorkspaceOption(graphOptions.workspace);
  const previousSymbolCount = graphOptions.refresh ? await readPreviousSymbolCount(workspaceRoot) : undefined;
  const loaded = await loadWorkspaceUnifiedGraph(workspaceRoot, { refresh: graphOptions.refresh, scanPolicy: graphOptions.scanPolicy });
  const kernelProfile = loaded.kernelProfile ?? await detectWorkspaceKernelProfile(workspaceRoot);
  const handoffFreshness = await readHandoffFreshness(workspaceRoot, loaded.graph.generatedAt);

  let productGraph;
  if (checkOptions.productGraphId) {
    await applyProductGraphCliDataDir({ explicitDataDir: checkOptions.dataDir });
    productGraph = await options.loadProductGraphProjection!(checkOptions.productGraphId, {
      dataDir: checkOptions.dataDir,
    });
  }

  const fusion = evaluateOagFusionChecks({
    graph: loaded.graph,
    kernelProfile,
    handoffFreshness,
    productGraph,
    previousSymbolCount,
  });

  const ecosystemSupport = summarizeEcosystemSupportForAgents({
    graph: loaded.graph,
    kernelProfile,
  });

  const docLinkHygiene = summarizeDocLinkHygiene(loaded.graph);
  const harnessMetadata = loadHarnessWorkspaceMetadata(workspaceRoot);
  const specQuality = evaluateGraphSpecQuality(loaded.graph, { metadata: harnessMetadata });
  const verificationMap = buildVerificationMap(loaded.graph, harnessMetadata);
  const contextNoiseDiagnostics = buildHarnessContextNoiseDiagnostics(workspaceRoot, loaded.graph, {
    metadata: harnessMetadata,
    kernelProfile,
  });
  const contextNoise = evaluateContextNoise(loaded.graph, contextNoiseDiagnostics);
  const agentHarnessReport = buildAgentHarnessReport({
    graph: loaded.graph,
    kernelProfile,
    metadata: harnessMetadata,
    handoffFreshness,
    contextNoise,
    contextNoiseDiagnostics,
    specQuality,
    verificationMap,
  });
  const agenticSdlcScorecard = buildAgenticSdlcScorecard({
    workspaceRoot,
    graph: loaded.graph,
    kernelProfile,
    metadata: harnessMetadata,
    handoffFreshness,
    fusion,
    specQuality,
    verificationMap,
    contextNoise,
  });
  const harnessImprovementProposals = await buildWorkspaceHarnessImprovementProposals(workspaceRoot, loaded);
  const outcome = resolveGraphCheckOutcome({
    fusionOk: fusion.ok,
    harnessOk: agentHarnessReport.ok,
  });
  const payload = {
    status: outcome.status,
    workspaceRoot,
    fromCache: loaded.fromCache,
    mode: checkOptions.mode,
    /** Combined default outcome (fusion AND harness). */
    ok: outcome.ok,
    /** Graph integrity / OAG fusion component. */
    fusionOk: outcome.fusionOk,
    /** Agentic harness readiness component (`agentHarnessReport.ok`). */
    harnessOk: outcome.harnessOk,
    failingComponents: outcome.failingComponents,
    reasonCodes: outcome.reasonCodes,
    hardFailCount: fusion.hardFailCount,
    warnCount: fusion.warnCount,
    checks: fusion.checks,
    handoffFreshness,
    activeScannerIds: loaded.graph.activeScannerIds,
    ecosystemSupport,
    analyzers: loaded.graph.analyzers ?? [],
    symbolCount: loaded.graph.nodes.filter((node) => node.kind === "symbol").length,
    docLinkHygiene,
    specQuality,
    contextNoise,
    agentHarnessReport,
    agenticSdlcScorecard,
    verificationMap,
    harnessImprovementProposals,
  };

  if (graphOptions.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`Workspace: ${workspaceRoot}`);
    console.log(`Mode: ${checkOptions.mode}`);
    console.log(`Fusion: ${outcome.fusionOk ? "PASS" : "FAIL"}`);
    console.log(`Harness: ${outcome.harnessOk ? "READY" : "NEEDS ATTENTION"}`);
    if (outcome.failingComponents.length > 0) {
      console.log(`Failing components: ${outcome.failingComponents.join(", ")}`);
    }
    if (outcome.reasonCodes.length > 0) {
      console.log(`Reason codes: ${outcome.reasonCodes.join(", ")}`);
    }
    console.log(`Checks: ${fusion.checks.length} (${fusion.hardFailCount} fail, ${fusion.warnCount} warn)`);
    for (const check of fusion.checks) {
      console.log(`- [${check.severity}] ${check.title}: ${check.detail}`);
    }
    console.log(`Handoff: ${handoffFreshness.detail}`);
    const ecosystemLines = renderEcosystemScannerHealthMarkdown({
      kernelProfile,
      graph: loaded.graph,
      analyzers: loaded.graph.analyzers,
    });
    if (ecosystemLines.length > 0) {
      console.log("Ecosystem scanner health:");
      for (const line of ecosystemLines) {
        console.log(line.startsWith("-") ? line : `- ${line}`);
      }
    }
    const matrixLines = renderEcosystemSupportMatrixMarkdown({
      kernelProfile,
      graph: loaded.graph,
    });
    if (matrixLines.length > 0) {
      console.log("Ecosystem support matrix:");
      for (const line of matrixLines) {
        console.log(line.startsWith("-") ? line : `- ${line}`);
      }
    }
    if (loaded.graph.analyzers?.length) {
      console.log("Optional analyzers:");
      for (const analyzer of loaded.graph.analyzers) {
        console.log(`- ${analyzer.id}: ${analyzer.status}${analyzer.fallbackReason ? ` (${analyzer.fallbackReason})` : ""}`);
      }
    }
    if (docLinkHygiene.brokenCount > 0) {
      console.log(`Broken doc links: ${docLinkHygiene.brokenCount}`);
      for (const entry of docLinkHygiene.diagnostics.slice(0, 8)) {
        const location = entry.line ? `${entry.sourcePath}:${entry.line}` : entry.sourcePath;
        console.log(`- ${location} — ${entry.reason}: ${entry.rawTarget}`);
      }
    }
    for (const line of summarizeGraphContextNoiseHuman(contextNoise)) {
      console.log(line);
    }
    console.log(`Agent harness: ${agentHarnessReport.ok ? "READY" : "NEEDS ATTENTION"} (spec ${agentHarnessReport.specQualityScore}/100, noise ${agentHarnessReport.contextNoiseScore}/100)`);
    for (const line of summarizeAgenticSdlcScorecardHuman(agenticSdlcScorecard)) {
      console.log(line);
    }
    console.log(`Graph handoff: ${agentHarnessReport.graphFreshness.isStale ? "stale" : "current"} — ${agentHarnessReport.graphFreshness.detail}`);
    if (agentHarnessReport.readBeforeCoding.length > 0) {
      console.log(`Read before coding: ${agentHarnessReport.readBeforeCoding.slice(0, 4).join(", ")}`);
    }
    if (agentHarnessReport.verifyBeforeDone.length > 0) {
      console.log(`Verify before done: ${agentHarnessReport.verifyBeforeDone.slice(0, 4).join(", ")}`);
    }
    if (agentHarnessReport.missingInstructions.length > 0) {
      console.log(`Harness missing: ${agentHarnessReport.missingInstructions.slice(0, 4).join(", ")}`);
    }
    if (agentHarnessReport.conflictingInstructions.length > 0) {
      console.log(`Harness conflicts: ${agentHarnessReport.conflictingInstructions.length}`);
    }
    for (const line of summarizeHarnessImprovementProposalsHuman(harnessImprovementProposals)) {
      console.log(line);
    }
    // Combined result — never PASS when ok is false (Slice 5B).
    console.log(`Result: ${outcome.resultLabel}`);
  }

  // hard: combined ok false → nonzero exit; warn: exit 0 but payload stays honest.
  if (!outcome.ok && checkOptions.mode === "hard") {
    process.exitCode = 1;
  }

  return payload;
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (!process.env.VITEST && /\/(?:src|dist)\/cli\/graphCheck\.(?:ts|js)$/.test(invokedPath)) {
  runGraphCheckCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
