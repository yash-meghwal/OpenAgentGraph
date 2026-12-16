import { summarizeGraphWorkflowTiming } from "@openagentgraph/shared";
import { runOfflineKernelGraphExport } from "./offlineGraphExport.js";
import { readGraphWorkspaceCliValue, requireWorkspaceOption } from "./graphWorkspace.js";
import { parseScanPolicyFromArgv, type ScanPolicy } from "../scanPolicy.js";

interface GraphExportCliOptions {
  workspace?: string;
  refresh: boolean;
  offlineOnly: boolean;
  redactRoot: boolean;
  scanPolicy: ScanPolicy;
}

interface GraphExportFormatOptions {
  writeJson: boolean;
  writeHtml: boolean;
  writeWiki: boolean;
  writeReport: boolean;
}

function parseGraphExportArgv(argv: string[]) {
  const policyParse = parseScanPolicyFromArgv(argv);
  if (policyParse.errors.length > 0) {
    throw new Error(policyParse.errors[0]);
  }
  const options: GraphExportCliOptions = {
    refresh: false,
    offlineOnly: false,
    redactRoot: false,
    scanPolicy: policyParse.policy,
  };
  const formats: GraphExportFormatOptions = {
    writeJson: false,
    writeHtml: false,
    writeWiki: false,
    writeReport: false,
  };
  const positionals: string[] = [];
  const restArgv = policyParse.restArgv;

  for (let index = 0; index < restArgv.length; index += 1) {
    const arg = restArgv[index];
    if (arg === "--workspace") {
      options.workspace = readGraphWorkspaceCliValue(restArgv, index);
      index += 1;
    } else if (arg === "--refresh") {
      options.refresh = true;
    } else if (arg === "--offline-only") {
      options.offlineOnly = true;
    } else if (arg === "--redact-root") {
      options.redactRoot = true;
    } else if (arg === "--json") {
      formats.writeJson = true;
    } else if (arg === "--html") {
      formats.writeHtml = true;
    } else if (arg === "--wiki") {
      formats.writeWiki = true;
    } else if (arg === "--report") {
      formats.writeReport = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown graph:export option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  const anyExplicit = formats.writeJson || formats.writeHtml || formats.writeWiki || formats.writeReport;
  const resolvedFormats = anyExplicit
    ? formats
    : {
        writeJson: true,
        writeHtml: true,
        writeWiki: true,
        writeReport: true,
      };

  if (positionals.length > 0) {
    throw new Error(`Unknown graph:export arguments: ${positionals.join(" ")}`);
  }

  return { options, formats: resolvedFormats };
}

function assertOfflineOnlyContract() {
  if (process.env.OPENAGENTGRAPH_FORCE_PROVIDER_EXPORT === "1") {
    throw new Error("graph:export --offline-only cannot run when OPENAGENTGRAPH_FORCE_PROVIDER_EXPORT=1.");
  }
}

export async function runGraphExportCli(argv = process.argv.slice(2)) {
  const { options, formats } = parseGraphExportArgv(argv);
  const workspaceRoot = requireWorkspaceOption(options.workspace);
  if (options.offlineOnly) {
    assertOfflineOnlyContract();
  }

  const exportResult = await runOfflineKernelGraphExport(workspaceRoot, {
    writeJson: formats.writeJson,
    writeHtml: formats.writeHtml,
    writeWiki: formats.writeWiki,
    writeReport: formats.writeReport,
    redactRoot: options.redactRoot,
    captureStageTimings: true,
    scanPolicy: options.scanPolicy,
  });

  const { graph, kernelProfile, writtenPaths, stageTimings } = exportResult;

  const payload = {
    status: "graph_export_complete",
    workspaceRoot,
    offlineOnly: options.offlineOnly,
    redactRoot: options.redactRoot,
    formats,
    writtenPaths,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    activeScannerIds: graph.activeScannerIds,
    primaryType: kernelProfile.primaryType,
    stageTimings,
  };

  console.log(`Workspace: ${workspaceRoot}`);
  if (options.offlineOnly) {
    console.log("Mode: offline-only (kernel scan, no server/SQLite/provider APIs)");
  }
  if (options.redactRoot) {
    console.log("Presentation: share-safe root redaction enabled for report/wiki/html refresh commands");
  }
  console.log(`Nodes: ${graph.nodes.length} | Edges: ${graph.edges.length}`);
  console.log(`Scanners: ${graph.activeScannerIds.join(", ") || "generic"}`);
  for (const outputPath of writtenPaths) {
    console.log(`Wrote ${outputPath}`);
  }
  if (stageTimings) {
    console.log(summarizeGraphWorkflowTiming(stageTimings).join("\n"));
  }
  return payload;
}

const invokedPath = process.argv[1]?.replace(/\\/g, "/") ?? "";
if (!process.env.VITEST && /\/(?:src|dist)\/cli\/graphExport\.(?:ts|js)$/.test(invokedPath)) {
  runGraphExportCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}