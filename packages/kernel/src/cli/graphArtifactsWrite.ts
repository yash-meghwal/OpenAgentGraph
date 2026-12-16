import fs from "fs/promises";
import path from "path";
import type { GraphIncrementalManifest, UnifiedCodeGraph, WorkspaceKernelProfile } from "@openagentgraph/shared";
import {
  buildAgentHarnessReport,
  buildGraphExportDocument,
  renderUnifiedGraphHandoffReport,
  renderUnifiedGraphHtml,
  renderUnifiedGraphWiki,
  type GraphWorkflowTimingCollector,
} from "@openagentgraph/shared";
import {
  buildHarnessContextNoiseDiagnostics,
  loadHarnessWorkspaceMetadata,
} from "./graphHarnessMetadata.js";
import { writeHandoffBinding, type HandoffInputEvidence } from "./handoffFreshness.js";
import type { ScanPolicy } from "../scanPolicy.js";
import {
  GRAPH_EXPORT_DIR_NAME,
  GRAPH_HANDOFF_FILE_NAME,
  GRAPH_HTML_FILE_NAME,
  GRAPH_JSON_FILE_NAME,
  GRAPH_MANIFEST_FILE_NAME,
  GRAPH_WIKI_INDEX_FILE_NAME,
  readPreviousSymbolCount,
  resolveGraphArtifactPath,
} from "./graphWorkspace.js";

export interface WriteGraphArtifactsOptions {
  writeJson?: boolean;
  writeWiki?: boolean;
  writeHtml?: boolean;
  writeReport?: boolean;
  manifest?: GraphIncrementalManifest;
  kernelProfile?: WorkspaceKernelProfile;
  handoffUpdatedAt?: string;
  /** Workspace-relative handoff report path; defaults to GRAPH_REPORT.md. */
  handoffPath?: string;
  redactRoot?: boolean;
  workflowTiming?: GraphWorkflowTimingCollector;
  /**
   * Input fingerprints captured before the scan that produced `graph`. When provided with
   * writeReport, a content freshness binding is written for the exact report bytes; without it
   * the report stays unverified rather than being certified from later state.
   */
  handoffInputEvidence?: HandoffInputEvidence;
  /** Scan policy used for that scan; its material fields are recorded in the binding. */
  scanPolicy?: ScanPolicy;
}

export async function writeGraphArtifacts(
  workspaceRoot: string,
  graph: UnifiedCodeGraph,
  options: WriteGraphArtifactsOptions = {}
) {
  const {
    writeJson = true,
    writeWiki = true,
    writeHtml = false,
    writeReport = false,
    manifest,
    kernelProfile,
    handoffUpdatedAt = new Date().toISOString(),
    handoffPath = GRAPH_HANDOFF_FILE_NAME,
    redactRoot = false,
    handoffInputEvidence,
    scanPolicy,
  } = options;
  const writtenPaths: string[] = [];
  const previousSymbolCount = await readPreviousSymbolCount(workspaceRoot);

  const exportGraph = buildGraphExportDocument(graph, kernelProfile, {
    exportedAt: handoffUpdatedAt,
    redactRoot,
  });

  if (writeJson) {
    const outputPath = resolveGraphArtifactPath(workspaceRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_JSON_FILE_NAME));
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, `${JSON.stringify(exportGraph, null, 2)}\n`, "utf8");
    writtenPaths.push(outputPath);
  }

  if (manifest && writeJson) {
    const outputPath = resolveGraphArtifactPath(workspaceRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_MANIFEST_FILE_NAME));
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    writtenPaths.push(outputPath);
  }

  const harnessMetadata = (writeWiki || writeReport || writeHtml)
    ? loadHarnessWorkspaceMetadata(workspaceRoot)
    : undefined;
  const harnessHandoffFreshness = writeReport
    ? {
      isStale: false as const,
      handoffPath,
      graphGeneratedAt: graph.generatedAt,
      handoffUpdatedAt,
      detail: "Handoff written during graph artifact update.",
    }
    : undefined;
  const agentHarnessReport = harnessMetadata
    ? buildAgentHarnessReport({
      graph: exportGraph,
      kernelProfile,
      metadata: harnessMetadata,
      handoffPath,
      handoffFreshness: harnessHandoffFreshness,
      contextNoiseDiagnostics: buildHarnessContextNoiseDiagnostics(workspaceRoot, exportGraph, {
        metadata: harnessMetadata,
        kernelProfile,
      }),
    })
    : undefined;

  if (writeHtml && kernelProfile) {
    const outputPath = resolveGraphArtifactPath(workspaceRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_HTML_FILE_NAME));
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(
      outputPath,
      renderUnifiedGraphHtml(exportGraph, { kernelProfile, redactRoot, agentHarnessReport }),
      "utf8"
    );
    writtenPaths.push(outputPath);
  }

  if (writeWiki) {
    const outputPath = resolveGraphArtifactPath(workspaceRoot, path.join(GRAPH_EXPORT_DIR_NAME, GRAPH_WIKI_INDEX_FILE_NAME));
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(
      outputPath,
      renderUnifiedGraphWiki(exportGraph, { kernelProfile, redactRoot, agentHarnessReport }),
      "utf8"
    );
    writtenPaths.push(outputPath);
  }

  if (writeReport && kernelProfile) {
    const outputPath = resolveGraphArtifactPath(workspaceRoot, handoffPath);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const reportBytes = Buffer.from(
      renderUnifiedGraphHandoffReport(exportGraph, {
        kernelProfile,
        handoffPath,
        redactRoot,
        agentHarnessReport,
        handoffFreshness: agentHarnessReport?.graphFreshness ?? {
          isStale: false,
          handoffPath,
          graphGeneratedAt: graph.generatedAt,
          handoffUpdatedAt,
          detail: "Handoff written during graph artifact update.",
        },
        previousSymbolCount,
      }),
      "utf8"
    );
    await fs.writeFile(outputPath, reportBytes);
    writtenPaths.push(outputPath);
    // Bind freshness to these exact bytes. Not listed in writtenPaths: it is internal .oag
    // metadata, and callers without pre-scan evidence leave the report unverified.
    if (handoffInputEvidence) {
      await writeHandoffBinding(workspaceRoot, {
        handoffPath,
        reportBytes,
        evidence: handoffInputEvidence,
        scanPolicy,
      });
    }
  }

  return writtenPaths;
}