/**
 * Offline static dogfood — provider-free scan/export without SQLite/product-graph/server.
 * Not behavior-identical to backend Product Graph dogfood (`npm run dogfood`).
 */
import fs from "fs/promises";
import path from "path";
import {
  GraphWorkflowTimingCollector,
  summarizeGraphWorkflowTiming,
} from "@openagentgraph/shared";
import { isPathInsideRoot } from "../productGraphHandoffTrust.js";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { readGraphWorkspaceCliValue } from "./graphWorkspace.js";
import { runKernelWorkspaceScan } from "../scanner/kernel/scanKernel.js";
import { parseScanPolicyFromArgv, type ScanPolicy } from "../scanPolicy.js";

const DEFAULT_HANDOFF_OUTPUT = "GRAPH_REPORT.md";

export const OFFLINE_DOGFOOD_MODE = "offline_static" as const;

interface DogfoodCliOptions {
  workspace?: string;
  output?: string;
  json: boolean;
  noExport: boolean;
  scanPolicy: ScanPolicy;
}

function readRequiredCliValue(argv: string[], index: number, flag: string) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value.`);
  }
  return value;
}

function parseArgs(argv: string[]): DogfoodCliOptions {
  const policyParse = parseScanPolicyFromArgv(argv);
  if (policyParse.errors.length > 0) {
    throw new Error(policyParse.errors[0]);
  }
  const options: DogfoodCliOptions = {
    json: false,
    noExport: false,
    scanPolicy: policyParse.policy,
  };

  for (let index = 0; index < policyParse.restArgv.length; index += 1) {
    const arg = policyParse.restArgv[index];
    if (arg === "--workspace") {
      options.workspace = readGraphWorkspaceCliValue(policyParse.restArgv, index);
      index += 1;
    } else if (arg === "--output") {
      options.output = readRequiredCliValue(policyParse.restArgv, index, "--output");
      index += 1;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--no-export") {
      options.noExport = true;
    } else {
      throw new Error(`Unknown dogfood option: ${arg}`);
    }
  }

  return options;
}

async function pathExists(directoryPath: string) {
  try {
    const stat = await fs.stat(directoryPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function resolveOutputPath(workspaceRoot: string, output: string) {
  const root = path.resolve(workspaceRoot);
  const candidate = path.resolve(root, output);
  if (!isPathInsideRoot(root, candidate)) {
    throw new Error("--output must resolve inside the target workspace root.");
  }
  return candidate;
}

function handoffWritten(writtenPaths: string[], handoffOutput: string, absoluteHandoff: string) {
  const normalizedHandoff = handoffOutput.replace(/\\/g, "/");
  return writtenPaths.some((p) => {
    const normalized = p.replace(/\\/g, "/");
    return path.resolve(p) === absoluteHandoff || normalized.endsWith(normalizedHandoff);
  });
}

export async function runDogfoodCli(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (!parsed.workspace) {
    throw new Error('Dogfood requires --workspace "<absolute path>".');
  }

  const workspaceRoot = path.resolve(parsed.workspace);
  if (!(await pathExists(workspaceRoot))) {
    throw new Error(`Workspace path does not exist or is not a directory: ${workspaceRoot}`);
  }

  const handoffOutput = parsed.output ?? DEFAULT_HANDOFF_OUTPUT;
  const absoluteHandoff = resolveOutputPath(workspaceRoot, handoffOutput);
  const workflowTiming = new GraphWorkflowTimingCollector();

  let staticExportPaths: string[] = [];
  let staticNodeCount = 0;
  let staticEdgeCount = 0;
  let staticScannerIds: string[] = [];
  let fileCount = 0;
  let symbolCount = 0;
  let skippedDirectoryCount = 0;
  let diagnostics: string[] = [];
  let detectedProjectTypes: string[] = [];
  let profileWarnings: string[] = [];
  let artifactWritten = false;

  if (!parsed.noExport) {
    const staticExport = await runOfflineKernelGraphExport(workspaceRoot, {
      handoffPath: handoffOutput,
      workflowTiming,
      captureStageTimings: true,
      scanPolicy: parsed.scanPolicy,
    });
    staticExportPaths = staticExport.writtenPaths;
    staticNodeCount = staticExport.graph.nodes.length;
    staticEdgeCount = staticExport.graph.edges.length;
    staticScannerIds = staticExport.graph.activeScannerIds;
    const plan = staticExport.scanResult.scanPlan;
    fileCount = plan.summary.fileCount;
    symbolCount = plan.summary.symbolCount;
    skippedDirectoryCount = plan.summary.skippedDirectoryCount;
    diagnostics = plan.summary.diagnostics ?? staticExport.graph.diagnostics ?? [];
    detectedProjectTypes = plan.summary.workspaceProfile?.detectedProjectTypes
      ?? [staticExport.kernelProfile.primaryType, ...staticExport.kernelProfile.secondaryTypes].filter(Boolean);
    profileWarnings = plan.summary.workspaceProfile?.warnings
      ?? staticExport.kernelProfile.warnings
      ?? [];

    if (!handoffWritten(staticExportPaths, handoffOutput, absoluteHandoff)) {
      throw new Error(`Static export did not write the requested handoff report: ${handoffOutput}`);
    }
    artifactWritten = true;
  } else {
    const scanResult = await runKernelWorkspaceScan(workspaceRoot, {
      workflowTiming,
      captureStageTimings: true,
      scanPolicy: parsed.scanPolicy,
    });
    staticNodeCount = scanResult.unifiedGraph.nodes.length;
    staticEdgeCount = scanResult.unifiedGraph.edges.length;
    staticScannerIds = scanResult.unifiedGraph.activeScannerIds;
    const plan = scanResult.scanPlan;
    fileCount = plan.summary.fileCount;
    symbolCount = plan.summary.symbolCount;
    skippedDirectoryCount = plan.summary.skippedDirectoryCount;
    diagnostics = plan.summary.diagnostics ?? scanResult.unifiedGraph.diagnostics ?? [];
    detectedProjectTypes = plan.summary.workspaceProfile?.detectedProjectTypes
      ?? [scanResult.kernelProfile.primaryType, ...scanResult.kernelProfile.secondaryTypes].filter(Boolean);
    profileWarnings = plan.summary.workspaceProfile?.warnings
      ?? scanResult.kernelProfile.warnings
      ?? [];
    artifactWritten = false;
  }

  const stageTimings = workflowTiming.buildReport();
  const payload = {
    status: "dogfood_complete" as const,
    mode: OFFLINE_DOGFOOD_MODE,
    productGraphApplied: false as const,
    databaseUsed: false as const,
    workspaceRoot,
    artifactWritten,
    // Only report a handoff path when a handoff file was actually written.
    outputPath: artifactWritten ? absoluteHandoff : undefined,
    writtenPaths: artifactWritten ? staticExportPaths : [],
    offline: true as const,
    staticExport: parsed.noExport
      ? undefined
      : {
          writtenPaths: staticExportPaths,
          nodeCount: staticNodeCount,
          edgeCount: staticEdgeCount,
          activeScannerIds: staticScannerIds,
        },
    scan: {
      fileCount,
      symbolCount,
      skippedDirectoryCount,
      workspaceProfile: {
        detectedProjectTypes,
        warnings: profileWarnings,
      },
      diagnostics,
    },
    stageTimings,
    notes: [
      "Offline static dogfood: no Product Graph persistence and no SQLite database.",
      "For full Product Graph dogfood in this monorepo, run: npm run dogfood -- --workspace \"<path>\".",
    ],
  };

  if (parsed.json) {
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }

  console.log(`Workspace: ${workspaceRoot}`);
  console.log("Mode: offline_static dogfood (networkless; no Product Graph / SQLite)");
  console.log("Product Graph persistence: NOT performed (databaseUsed=false).");
  console.log('Full Product Graph dogfood (monorepo): npm run dogfood -- --workspace "<path>"');
  if (!parsed.noExport) {
    console.log(`Static export: ${staticNodeCount} nodes | ${staticEdgeCount} edges`);
    console.log(`Static scanners: ${staticScannerIds.join(", ") || "generic"}`);
    for (const writtenPath of staticExportPaths) {
      console.log(`Wrote ${writtenPath}`);
    }
  } else {
    console.log("Artifacts: none written (--no-export; scan-only).");
  }
  console.log(`Files indexed: ${fileCount}`);
  console.log(`Symbols indexed: ${symbolCount}`);
  console.log(`Skipped directories: ${skippedDirectoryCount}`);
  if (detectedProjectTypes.length > 0) {
    console.log(`Detected types: ${detectedProjectTypes.join(", ")}`);
  }
  for (const warning of profileWarnings) {
    console.log(`Warning: ${warning}`);
  }
  for (const diagnostic of diagnostics.slice(0, 20)) {
    console.log(diagnostic);
  }
  console.log(summarizeGraphWorkflowTiming(stageTimings).join("\n"));
  return payload;
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (!process.env.VITEST && /\/(?:src|dist)\/cli\/dogfood\.(?:ts|js)$/.test(invokedPath)) {
  runDogfoodCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
