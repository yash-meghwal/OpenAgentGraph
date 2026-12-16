import type { UnifiedCodeGraph, UnifiedCodeGraphNode, WorkspaceKernelProfile } from "./codeGraph.js";
import type { HarnessWorkspaceMetadata } from "./graphHarnessReadiness.js";
import {
  evaluateContextNoise,
  formatGraphContextNoiseMarkdown,
  type ContextNoiseDiagnostics,
  type GraphContextNoiseSummary,
} from "./graphContextNoise.js";
import {
  buildTaskVerificationPlan,
  classifyGoalTaskIntent,
  contextIntentToGoalIntent,
  contextIntentToVerificationHint,
  extractContextPathTerms,
  scorePathForGoalIntent,
  type ContextTaskIntent,
  type GoalTaskIntent,
  type GraphTaskVerificationSummary,
} from "./graphVerificationPlan.js";
import {
  buildAgentCodeContextSlice,
  evaluateOagFusionChecks,
  type GraphHandoffFreshnessResult,
} from "./graphFusion.js";
import { buildGraphCommunityHubSummaries } from "./graphCommunityHubs.js";
import {
  buildDocsHubSummaries,
  buildDocsLinkedToCodeSummaries,
  scoreDocSectionForQuery,
} from "./graphDocs.js";
import { summarizeDocLinkHygiene } from "./graphDocLinks.js";
import { summarizeDocLinkRepair } from "./graphDocRepair.js";
import {
  buildGraphGodNodeSummaries,
  filterUnifiedGraphByLens,
  recommendPrimaryGraphLens,
  type GraphTaskLensId,
} from "./graphLenses.js";
import { buildWorkspaceGraphQueryEntryPoints } from "./graphOperational.js";
import { extractContextSeedTerms } from "./graphContextSeedPolicy.js";
import { buildContextTermIndex, isExternalContextNode, scoreContextNode, weighContextTerms, type ContextTermIndex } from "./graphContextTermMatch.js";
import { getStartGuidanceReadFirstNodes, rankStartGuidanceNodes } from "./graphStartGuidance.js";
import { queryUnifiedCodeGraph } from "./graphQueryEngine.js";
import {
  isGraphCodeSurfaceKind,
  isGraphDocSurfaceKind,
  withoutIncidentalTestRequest,
  type GraphQueryIntentMode,
  type GraphQueryIntentSummary,
} from "./graphQueryIntent.js";
import { buildEcosystemSupportMatrix, toAgentEcosystemSupportRow } from "./graphEcosystemHealth.js";
import { sanitizeOperationalText } from "./safeText.js";
import { attachRetrievalIdsToNodes, encodeOagRetrievalId } from "./graphRetrieval.js";

export interface GraphAgentContextPackOptions {
  goal?: string;
  queryMode?: GraphQueryIntentMode;
  /** Explicit task intent; auto (default) uses classifier. */
  intent?: ContextTaskIntent;
  lens?: GraphTaskLensId;
  budget?: number;
  workspaceRoot?: string;
  redactRoot?: boolean;
  kernelProfile?: WorkspaceKernelProfile;
  handoffFreshness?: GraphHandoffFreshnessResult;
  includeVerification?: boolean;
  harnessMetadata?: HarnessWorkspaceMetadata;
  contextNoiseDiagnostics?: ContextNoiseDiagnostics;
  /**
   * Optional scan-policy diagnostics from a prior/kernel scan (Slice 3).
   * Used for hard warnings when requested tests/docs are policy-excluded.
   */
  scanPolicyDiagnostics?: {
    policyFingerprint?: string;
    coverage?: Array<{
      kind: string;
      path?: string;
      status: string;
      reasonCode: string;
      detail: string;
      hardWarning: boolean;
    }>;
    skippedCountsByReason?: Record<string, number>;
  };
  /**
   * Renders a candidate pack exactly as the caller will emit it; the budget applies to its string length
   * (UTF-16 code units). Defaults to the pack's compact JSON (JSON.stringify without indentation).
   */
  renderForBudget?: (pack: GraphAgentContextPack) => string;
  /** Label for the rendered representation in budget errors (for example "pretty JSON" or "Markdown"). */
  budgetRepresentation?: string;
}

export type ContextCoverageWarning = {
  severity: "hard" | "warn" | "info";
  code: string;
  path?: string;
  kind?: string;
  detail: string;
  suggestion?: string;
};

export interface GraphAgentContextPack {
  status: "graph_context_ready" | "graph_context_unavailable" | "graph_context_needs_attention";
  workspaceRoot: string;
  goal?: string;
  /** Requested CLI/API intent (auto when omitted). */
  requestedIntent: ContextTaskIntent;
  /** Resolved goal intent after explicit override or inference. */
  resolvedIntent: GoalTaskIntent;
  intentSource: "explicit" | "inferred";
  lens: GraphTaskLensId;
  generatedAt: string;
  fromCache: boolean;
  budget: number;
  estimatedSize: number;
  truncated: boolean;
  /**
   * Paths reserved as task-critical when the pack was built. Budget trimming keeps an actionable entry (read-first
   * node, likely file or likely test) for each; one lost anyway is reported by a hard critical_path_truncated
   * warning.
   */
  reservedCriticalPaths?: string[];
  /** Candidates omitted due to budget truncation. */
  truncatedPaths?: string[];
  /** Coverage / policy exclusion / truncation warnings. */
  coverageWarnings?: ContextCoverageWarning[];
  workspaceSummary: {
    nodeCount: number;
    edgeCount: number;
    symbolCount: number;
    docFileCount: number;
    primaryLens: GraphTaskLensId;
  };
  supportMatrix: Array<ReturnType<typeof toAgentEcosystemSupportRow>>;
  /** Support-matrix rows removed to fit the budget (the row with the most indexed files is kept). */
  supportMatrixOmittedByBudget?: number;
  analyzers: UnifiedCodeGraph["analyzers"];
  graphFreshness: GraphHandoffFreshnessResult | { detail: string };
  readFirstNodes: Array<{
    id: string;
    kind: string;
    label: string;
    path?: string;
    retrievalId: string;
  }>;
  communities: Array<{
    label: string;
    hubSummary: string;
    retrievalId: string;
  }>;
  relevantDocs: Array<{
    path: string;
    label: string;
    retrievalId: string;
  }>;
  likelyEntrypoints: string[];
  suggestedQueries: string[];
  suggestedPaths: string[];
  provenanceSummary: {
    hardFailCount: number;
    warnCount: number;
    ok: boolean;
  };
  risks: string[];
  retrievalHints: string[];
  queryEntryPoints: ReturnType<typeof buildWorkspaceGraphQueryEntryPoints>;
  queryIntent?: GraphQueryIntentSummary;
  taskVerification?: GraphTaskVerificationSummary;
  contextNoise: GraphContextNoiseSummary;
  /** Scanner-recorded unresolved dependency observations (whole indexed graph; see the note field). */
  dependencyEvidence: GraphContextDependencyEvidence;
}

/**
 * Recorded dependency-resolution observations from file-node metadata. These are what the scanner
 * recorded, not a completeness certificate: a missing edge is not proof of no dependency.
 */
export interface GraphContextDependencyEvidence {
  /** Always every indexed file node of the graph given to the pack builder (never a lens or read-first subset). */
  scope: "indexed_graph";
  /**
   * unresolved_recorded: at least one file recorded unresolved relative references (unknown files may coexist).
   * unknown: no unresolved references recorded, but some files carry dependency metadata without a usable
   *   unresolved-count observation (missing or invalid), so their resolution state is unknown.
   * no_unresolved_recorded: every file with dependency metadata recorded an explicit unresolved count of zero.
   * not_recorded: no file carries dependency metadata (no analyzed imports, or a graph written before it was kept).
   */
  status: "unresolved_recorded" | "unknown" | "no_unresolved_recorded" | "not_recorded";
  /** Files carrying any dependency metadata (import count, unresolved count or preview). */
  filesWithDependencyMetadata: number;
  /** Files whose scanner recorded an explicit unresolved count of zero. */
  filesWithRecordedZero: number;
  filesWithUnresolved: number;
  /**
   * Known subtotal of recorded unresolved occurrences (import/export/require/dynamic-import sites), not distinct
   * specifiers. Exact only when occurrenceCountIsLowerBound is false.
   */
  unresolvedOccurrenceCount: number;
  /** True when an unresolved file has no usable count or any file's result is unknown (filesWithUnknownResult > 0). */
  occurrenceCountIsLowerBound: boolean;
  /** Files with dependency metadata but no usable unresolved-count observation and no preview. */
  filesWithUnknownResult: number;
  /** Files carrying at least one present-but-unusable dependency value. */
  filesWithInvalidMetadata: number;
  /** Highest occurrence counts first, then display path; capped. */
  files: Array<{
    path: string;
    /** null when the recorded count was missing or invalid. */
    unresolvedOccurrences: number | null;
    /** The scanner's deduplicated, sorted, comma-joined and clipped text; not an exact list. */
    specifierPreview?: string;
  }>;
  /** Unknown-result files, by display path; capped. */
  unknownFiles: Array<{
    path: string;
    reason: "missing_unresolved_count" | "invalid_unresolved_count" | "invalid_metadata";
  }>;
  /** Unresolved files beyond the detail cap. */
  omittedFileCount: number;
  /** Unresolved detail entries removed to fit the context budget (the counts above stay complete). */
  detailOmittedByBudget: number;
  /** Unknown-result files beyond the detail cap. */
  unknownOmittedFileCount: number;
  /** Unknown-result detail entries removed to fit the context budget (filesWithUnknownResult stays complete). */
  unknownDetailOmittedByBudget: number;
  note: string;
}

const DEFAULT_CONTEXT_BUDGET = 12_000;
const DEPENDENCY_EVIDENCE_DETAIL_LIMIT = 8;
const DEPENDENCY_PREVIEW_LENGTH = 160;
const DEPENDENCY_EVIDENCE_NOTE =
  "Recorded scanner observations over the whole indexed graph: relative import/export/require specifiers that did not "
  + "resolve to an indexed file, so the graph has no edge for them. Counts are occurrences; specifierPreview is the "
  + "scanner's deduplicated, comma-joined, clipped text and not an exact list. Unresolved does not establish why (the "
  + "target may be absent, excluded, generated or unsupported) or that anything fails when run. Bare package imports "
  + "are counted separately and not included. unresolvedOccurrenceCount is a known subtotal (a lower bound when "
  + "occurrenceCountIsLowerBound is true). unknownFiles carry dependency metadata without a usable unresolved count, so "
  + "their state is unknown, not zero. Files without recorded import metadata are not proven resolved; this is not a "
  + "completeness certificate.";

function recordedCount(value: unknown): { present: boolean; valid?: number } {
  if (value === undefined) return { present: false };
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? { present: true, valid: value }
    : { present: true };
}

/**
 * Internal identity for deduplicating projections of one file. Unlike normalizeContextPath it keeps a leading
 * "/" so absolute paths reach the sanitizer intact; it is never emitted.
 */
function dependencyPathKey(value: string) {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function buildDependencyEvidence(graph: UnifiedCodeGraph): GraphContextDependencyEvidence {
  // One entry per file identity, so duplicate projections of a file are never counted twice.
  type Entry = {
    rawPath: string;
    imports?: number;
    importsInvalid: boolean;
    unresolved?: number;
    unresolvedInvalid: boolean;
    preview?: string;
    previewInvalid: boolean;
  };
  const byKey = new Map<string, Entry>();
  for (const node of graph.nodes) {
    if (!["code_file", "test", "config_file"].includes(node.kind) || !node.path || !node.metadata) continue;
    const imports = recordedCount(node.metadata.scannerImportCount);
    const unresolved = recordedCount(node.metadata.scannerUnresolvedDependencyCount);
    const rawPreview = node.metadata.scannerUnresolvedDependencies;
    if (!imports.present && !unresolved.present && rawPreview === undefined) continue;
    const preview = typeof rawPreview === "string" && rawPreview.trim() ? rawPreview : undefined;
    const key = dependencyPathKey(node.path);
    const entry = byKey.get(key) ?? { rawPath: node.path, importsInvalid: false, unresolvedInvalid: false, previewInvalid: false };
    if (compareText(node.path, entry.rawPath) < 0) entry.rawPath = node.path;
    if (imports.valid !== undefined) entry.imports = Math.max(entry.imports ?? 0, imports.valid);
    if (unresolved.valid !== undefined) entry.unresolved = Math.max(entry.unresolved ?? 0, unresolved.valid);
    if (preview !== undefined && (entry.preview === undefined || compareText(preview, entry.preview) < 0)) entry.preview = preview;
    entry.importsInvalid ||= imports.present && imports.valid === undefined;
    entry.unresolvedInvalid ||= unresolved.present && unresolved.valid === undefined;
    entry.previewInvalid ||= rawPreview !== undefined && rawPreview !== null && typeof rawPreview !== "string";
    byKey.set(key, entry);
  }

  type Unresolved = GraphContextDependencyEvidence["files"][number] & { key: string };
  type Unknown = GraphContextDependencyEvidence["unknownFiles"][number] & { key: string };
  const unresolvedFiles: Unresolved[] = [];
  const unknownFiles: Unknown[] = [];
  let filesWithRecordedZero = 0;
  let filesWithInvalidMetadata = 0;
  let unresolvedOccurrenceCount = 0;
  let unknownCount = false;
  for (const [key, entry] of byKey) {
    // Display text is sanitized from the original path, so absolute prefixes are still recognizable here.
    const display = safeText(entry.rawPath, graph.workspaceRoot, 300);
    const zeroWithPreview = entry.unresolved === 0 && entry.preview !== undefined;
    if (entry.importsInvalid || entry.unresolvedInvalid || entry.previewInvalid || zeroWithPreview) filesWithInvalidMetadata += 1;
    if ((entry.unresolved !== undefined && entry.unresolved > 0) || entry.preview !== undefined) {
      // A preview without a usable positive count is still an observation, with an unknown count.
      const occurrences = entry.unresolved !== undefined && entry.unresolved > 0 ? entry.unresolved : null;
      if (occurrences === null) unknownCount = true;
      else unresolvedOccurrenceCount += occurrences;
      unresolvedFiles.push({
        key,
        path: display,
        unresolvedOccurrences: occurrences,
        ...(entry.preview !== undefined
          ? { specifierPreview: safeText(entry.preview, graph.workspaceRoot, DEPENDENCY_PREVIEW_LENGTH) }
          : {}),
      });
    } else if (entry.unresolved === 0) {
      filesWithRecordedZero += 1;
    } else {
      // Dependency metadata without any usable unresolved observation: unknown, never an implied zero.
      unknownFiles.push({
        key,
        path: display,
        reason: entry.unresolvedInvalid
          ? "invalid_unresolved_count"
          : entry.imports !== undefined ? "missing_unresolved_count" : "invalid_metadata",
      });
    }
  }
  unresolvedFiles.sort((left, right) =>
    (right.unresolvedOccurrences ?? -1) - (left.unresolvedOccurrences ?? -1)
    || compareText(left.path, right.path)
    || compareText(left.key, right.key));
  unknownFiles.sort((left, right) => compareText(left.path, right.path) || compareText(left.key, right.key));

  const status: GraphContextDependencyEvidence["status"] = unresolvedFiles.length > 0
    ? "unresolved_recorded"
    : unknownFiles.length > 0
      ? "unknown"
      : filesWithRecordedZero > 0
        ? "no_unresolved_recorded"
        : "not_recorded";
  return {
    scope: "indexed_graph",
    status,
    filesWithDependencyMetadata: byKey.size,
    filesWithRecordedZero,
    filesWithUnresolved: unresolvedFiles.length,
    unresolvedOccurrenceCount,
    occurrenceCountIsLowerBound: unknownCount || unknownFiles.length > 0,
    filesWithUnknownResult: unknownFiles.length,
    filesWithInvalidMetadata,
    files: unresolvedFiles.slice(0, DEPENDENCY_EVIDENCE_DETAIL_LIMIT).map(({ key: _key, ...rest }) => rest),
    unknownFiles: unknownFiles.slice(0, DEPENDENCY_EVIDENCE_DETAIL_LIMIT).map(({ key: _key, ...rest }) => rest),
    omittedFileCount: Math.max(0, unresolvedFiles.length - DEPENDENCY_EVIDENCE_DETAIL_LIMIT),
    detailOmittedByBudget: 0,
    unknownOmittedFileCount: Math.max(0, unknownFiles.length - DEPENDENCY_EVIDENCE_DETAIL_LIMIT),
    unknownDetailOmittedByBudget: 0,
    note: DEPENDENCY_EVIDENCE_NOTE,
  };
}

function describeUnresolvedOccurrences(evidence: GraphContextDependencyEvidence) {
  const count = `${evidence.unresolvedOccurrenceCount}${evidence.occurrenceCountIsLowerBound ? "+" : ""}`;
  return `${count} unresolved relative import occurrence(s) recorded in ${evidence.filesWithUnresolved} indexed file(s)`;
}

function describeUnknownResults(evidence: GraphContextDependencyEvidence) {
  return `${evidence.filesWithUnknownResult} file(s) with dependency metadata but no usable unresolved count (resolution unknown)`;
}

function safeText(value: string, workspaceRoot?: string, maxLength = 500): string {
  return sanitizeOperationalText(value, { workspaceRoot, maxLength });
}

function tokenizeGoal(goal?: string): string[] {
  if (!goal?.trim()) return [];
  return goal
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2);
}

function buildSuggestedQueries(goal: string | undefined, lens: GraphTaskLensId, seeds: string[]) {
  const suggestions = new Set<string>();
  if (goal?.trim()) suggestions.add(goal.trim());
  for (const seed of seeds.slice(0, 3)) {
    suggestions.add(seed);
  }
  if (lens !== "all") suggestions.add(`${lens} entrypoints`);
  return [...suggestions].slice(0, 6);
}

function buildSuggestedPaths(seeds: string[]) {
  if (seeds.length < 2) return [];
  return [`${seeds[0]} → ${seeds[1]}`];
}

function normalizeContextPath(value: string) {
  return value.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
}

function isReservedCriticalPath(path: string | undefined, reserved: Set<string>) {
  if (!path) return false;
  const normalized = normalizeContextPath(path);
  if (reserved.has(normalized)) return true;
  for (const critical of reserved) {
    if (normalized.endsWith(`/${critical}`) || critical.endsWith(`/${normalized}`)) return true;
  }
  return false;
}

/**
 * Reserved critical paths with no actionable entry left (read-first node, likely file or likely test). Presence is
 * judged only from retained entries, never from the reservedCriticalPaths declaration itself.
 */
function lostCriticalPaths(pack: GraphAgentContextPack, reservedPaths: Set<string>): string[] {
  const present = new Set<string>();
  for (const path of [...(pack.taskVerification?.likelyFiles ?? []), ...(pack.taskVerification?.likelyTests ?? [])]) {
    present.add(normalizeContextPath(path));
  }
  for (const node of pack.readFirstNodes) {
    if (node.path) present.add(normalizeContextPath(node.path));
  }
  return [...reservedPaths].filter((path) => {
    const normalized = normalizeContextPath(path);
    if (present.has(normalized)) return false;
    for (const candidate of present) {
      if (candidate.endsWith(`/${normalized}`) || normalized.endsWith(`/${candidate}`)) return false;
    }
    return true;
  });
}

/**
 * Thrown when the protected content of a context pack cannot fit the requested budget. No pack is produced.
 * measuredSize is the rendered size after every trimming step this builder applies; it is not a proven minimum.
 */
export class GraphContextBudgetError extends Error {
  readonly code = "context_budget_insufficient";

  constructor(readonly requestedBudget: number, readonly measuredSize: number, readonly representation: string) {
    super(
      `Context budget too small: requested ${requestedBudget} characters (UTF-16 code units) of ${representation} output, `
      + `but after removing all trimmable content the ${representation} output still measured ${measuredSize}. `
      + "No context pack was produced; increase --budget or narrow the request.",
    );
    this.name = "GraphContextBudgetError";
  }
}

/**
 * Final pack for a trimming state: truncation warnings, hard-warning status and truncated flag applied, and
 * estimatedSize set to the length of this pack's own compact JSON (including the estimatedSize field itself).
 */
function finalizeBudgetedPack(
  pack: GraphAgentContextPack,
  budget: number,
  reservedPaths: Set<string>,
  truncated: boolean,
  truncatedPaths: string[]
): GraphAgentContextPack {
  const mutable = structuredClone(pack) as GraphAgentContextPack;
  mutable.truncated = pack.truncated || truncated;
  if (truncatedPaths.length > 0) {
    mutable.truncatedPaths = truncatedPaths.slice(0, 32);
    const warnings = mutable.coverageWarnings ?? [];
    warnings.push({
      severity: "warn",
      code: "context_budget_truncated",
      detail: `Context budget (${budget} chars) removed ${truncatedPaths.length} lower-priority candidate(s). Task-critical sources/tests were reserved when present.`,
      suggestion: "Increase --budget or narrow --goal/--intent if critical items are still missing.",
    });
    mutable.coverageWarnings = warnings;
    // Hard-warn only when a reserved path is no longer present on critical surfaces
    // (likelyFiles / likelyTests / readFirst), not merely dropped from a soft list.
    const lostCritical = lostCriticalPaths(mutable, reservedPaths);
    if (lostCritical.length > 0) {
      mutable.status = "graph_context_needs_attention";
      warnings.push({
        severity: "hard",
        code: "critical_path_truncated",
        detail: `Task-critical path(s) truncated from context: ${lostCritical.slice(0, 6).join(", ")}.`,
      });
      mutable.coverageWarnings = warnings;
    }
  }
  if (mutable.coverageWarnings?.some((warning) => warning.severity === "hard") && mutable.status === "graph_context_ready") {
    mutable.status = "graph_context_needs_attention";
  }
  // Fixed point: the length depends on the digits of estimatedSize itself.
  mutable.estimatedSize = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const length = JSON.stringify(mutable).length;
    if (length === mutable.estimatedSize) break;
    mutable.estimatedSize = length;
  }
  return mutable;
}

/**
 * Truncate lower-priority lists first; never drop the last actionable entry (read-first node, likely file or likely
 * test) for a distinct reserved critical path. A redundant projection of a reserved path (another node with the same
 * path) may go. Every size check measures render(finalized pack), i.e. the representation that actually
 * consumes the budget, including final warnings, status and size fields. Throws GraphContextBudgetError when the
 * fully trimmed rendering still exceeds the budget.
 *
 * Likely files and likely tests are trimmed as one transactional step: each removed path is re-listed in
 * truncatedPaths, so in JSON such a removal frees little space. The step is tried at its usual position and kept only
 * if the rendering then fits; otherwise the two lists, the ledger records the trial added and the truncation flag are
 * restored exactly, the plan-list and read-first trims run with the likely lists intact, and the step is replayed once
 * only if the pack still does not fit. A replayed step's omissions keep their original logical priority in
 * truncatedPaths (after the entries committed before the trial, ahead of the read-first omissions recorded since), and
 * every size check during the replay measures that order. This trades unreserved read-first detail for likely
 * recommendations; it does not lower the fully trimmed size.
 */
function enforceBudget(
  pack: GraphAgentContextPack,
  budget: number,
  reservedPaths: Set<string>,
  preferredSupportRowIndex: number,
  render: (pack: GraphAgentContextPack) => string,
  representation: string
): GraphAgentContextPack {
  const mutable = structuredClone(pack) as GraphAgentContextPack;
  let truncated = false;
  const truncatedPaths: string[] = [];
  const finalize = () => finalizeBudgetedPack(mutable, budget, reservedPaths, truncated, truncatedPaths);
  const overBudget = () => render(finalize()).length > budget;
  if (!overBudget()) {
    return finalize();
  }
  // While the deferred likely step is replayed, its omissions keep their original logical priority: each is inserted after
  // the entries committed before the trial and ahead of the read-first omissions recorded since. A path already in that
  // earlier prefix stays there; one already recorded by those read-first trims moves up once (still one distinct path).
  let replayInsertAt: number | undefined;
  const recordTruncated = (path?: string) => {
    if (!path) return;
    const normalized = normalizeContextPath(path);
    const recordedAt = truncatedPaths.indexOf(normalized);
    if (replayInsertAt === undefined) {
      if (recordedAt < 0) truncatedPaths.push(normalized);
      return;
    }
    if (recordedAt >= 0 && recordedAt < replayInsertAt) return;
    if (recordedAt >= 0) truncatedPaths.splice(recordedAt, 1);
    truncatedPaths.splice(replayInsertAt, 0, normalized);
    replayInsertAt += 1;
  };

  // Whether removing list[index] would leave some reserved path without any actionable entry. The count guards
  // below compare entries, not distinct paths, so on their own they can drop a path whose sibling path has two nodes.
  const removalLosesCriticalPath = <T>(list: T[], index: number): boolean => {
    const lostBefore = lostCriticalPaths(mutable, reservedPaths).length;
    const [entry] = list.splice(index, 1);
    const lostAfter = lostCriticalPaths(mutable, reservedPaths).length;
    list.splice(index, 0, entry!);
    return lostAfter > lostBefore;
  };

  const popNonCritical = <T extends { path?: string }>(list: T[]): boolean => {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const entry = list[index]!;
      if (isReservedCriticalPath(entry.path, reservedPaths) && removalLosesCriticalPath(list, index)) {
        continue;
      }
      if (isReservedCriticalPath(entry.path, reservedPaths) && list.length <= reservedPaths.size) {
        continue;
      }
      if (isReservedCriticalPath(entry.path, reservedPaths) && list.filter((item) =>
        isReservedCriticalPath(item.path, reservedPaths)
      ).length <= 1) {
        continue;
      }
      const [removed] = list.splice(index, 1);
      recordTruncated(removed?.path);
      return true;
    }
    // Last resort: pop non-reserved only
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (!isReservedCriticalPath(list[index]?.path, reservedPaths)) {
        const [removed] = list.splice(index, 1);
        recordTruncated(removed?.path);
        return true;
      }
    }
    return false;
  };

  // 0) Workspace diagnostics before any task content: noise item detail below high severity (score, recommendations
  // and high-severity items stay), then support-matrix rows beyond the first. Both record how many entries were omitted.
  while (overBudget()) {
    let index = mutable.contextNoise.noiseItems.length - 1;
    while (index >= 0 && mutable.contextNoise.noiseItems[index]!.severity === "high") index -= 1;
    if (index < 0) break;
    mutable.contextNoise.noiseItems.splice(index, 1);
    mutable.contextNoise.itemsOmittedByBudget = (mutable.contextNoise.itemsOmittedByBudget ?? 0) + 1;
    truncated = true;
  }
  let keptSupportRowIndex = preferredSupportRowIndex;
  while (overBudget() && mutable.supportMatrix.length > 1) {
    const last = mutable.supportMatrix.length - 1;
    if (last === keptSupportRowIndex) {
      mutable.supportMatrix.splice(last - 1, 1);
      keptSupportRowIndex -= 1;
    } else {
      mutable.supportMatrix.pop();
    }
    mutable.supportMatrixOmittedByBudget = (mutable.supportMatrixOmittedByBudget ?? 0) + 1;
    truncated = true;
  }

  // 1) Drop stale/low-value docs first
  while (overBudget() && mutable.relevantDocs.length > 0) {
    const staleIdx = mutable.relevantDocs.map((doc, index) => ({ doc, index }))
      .filter(({ doc }) => /plan-|stale|GRAPH_REPORT/i.test(doc.path))
      .map(({ index }) => index)
      .pop();
    if (staleIdx === undefined) break;
    const [removed] = mutable.relevantDocs.splice(staleIdx, 1);
    recordTruncated(removed?.path);
    truncated = true;
  }

  // 2) Cap relevant docs / communities before touching critical sources
  const softKeys = ["relevantDocs", "communities", "risks", "retrievalHints", "suggestedQueries"] as const;
  for (const key of softKeys) {
    while (overBudget()) {
      const list = mutable[key];
      if (!Array.isArray(list) || list.length <= 1) break;
      if (key === "relevantDocs") {
        if (!popNonCritical(list as Array<{ path?: string }>)) break;
      } else {
        list.pop();
      }
      truncated = true;
    }
  }

  // Dependency evidence: trim per-file detail, never the summary counts or its coverage warning.
  while (overBudget() && mutable.dependencyEvidence.files.length > 0) {
    mutable.dependencyEvidence.files.pop();
    mutable.dependencyEvidence.detailOmittedByBudget += 1;
    truncated = true;
  }
  while (overBudget() && mutable.dependencyEvidence.unknownFiles.length > 0) {
    mutable.dependencyEvidence.unknownFiles.pop();
    mutable.dependencyEvidence.unknownDetailOmittedByBudget += 1;
    truncated = true;
  }

  // Likely files, then likely tests, with the existing rules: tail first, reserved likely files skipped, at least one
  // entry kept and at least one focused test reserved. Run once as a trial and, if deferred, once more after read-first.
  const trimLikelyLists = (verification: GraphTaskVerificationSummary) => {
    const files = verification.likelyFiles;
    while (overBudget() && files.length > 1) {
      let removed = false;
      for (let index = files.length - 1; index >= 0; index -= 1) {
        const path = files[index];
        if (typeof path === "string" && isReservedCriticalPath(path, reservedPaths)) continue;
        files.splice(index, 1);
        if (typeof path === "string") recordTruncated(path);
        removed = true;
        truncated = true;
        break;
      }
      if (!removed) break;
    }
    // Reserve at least one focused test when present
    const tests = verification.likelyTests;
    while (overBudget() && tests.length > 1) {
      let removed = false;
      for (let index = tests.length - 1; index >= 0; index -= 1) {
        if (isReservedCriticalPath(tests[index], reservedPaths) && tests.length <= 1) continue;
        if (isReservedCriticalPath(tests[index], reservedPaths) && index === 0) continue;
        if (isReservedCriticalPath(tests[index], reservedPaths) && removalLosesCriticalPath(tests, index)) continue;
        const [path] = tests.splice(index, 1);
        recordTruncated(path);
        removed = true;
        truncated = true;
        break;
      }
      if (!removed) break;
    }
  };
  let likelyDeferred = false;
  let replayPrefixLength = 0;

  if (mutable.taskVerification) {
    // Prefer dropping low-score docsToCheck before the likely lists.
    for (const key of ["docsToCheck", "riskNotes", "unsupportedAssumptions", "suggestedCommands"] as const) {
      const list = mutable.taskVerification[key];
      while (overBudget() && Array.isArray(list) && list.length > 1) {
        if (key === "docsToCheck") {
          let removed = false;
          for (let index = list.length - 1; index >= 0; index -= 1) {
            const path = list[index];
            if (typeof path === "string" && isReservedCriticalPath(path, reservedPaths)) continue;
            list.splice(index, 1);
            if (typeof path === "string") recordTruncated(path);
            removed = true;
            truncated = true;
            break;
          }
          if (!removed) break;
        } else {
          list.pop();
          truncated = true;
        }
      }
    }
    // Trial: keep the likely trims only if they alone make the rendering fit; otherwise restore both lists, the ledger
    // (the trial only appends to it) and the truncation flag exactly, keeping every earlier committed trim.
    const verification = mutable.taskVerification;
    const savedFiles = [...verification.likelyFiles];
    const savedTests = [...verification.likelyTests];
    const savedLedgerLength = truncatedPaths.length;
    const savedTruncated = truncated;
    trimLikelyLists(verification);
    if (overBudget()) {
      verification.likelyFiles.splice(0, verification.likelyFiles.length, ...savedFiles);
      verification.likelyTests.splice(0, verification.likelyTests.length, ...savedTests);
      truncatedPaths.length = savedLedgerLength;
      truncated = savedTruncated;
      likelyDeferred = true;
      replayPrefixLength = savedLedgerLength;
    }
    for (const key of ["beforeEditing", "afterEditing", "fallback"] as const) {
      const list = mutable.taskVerification.verificationPlan[key];
      while (overBudget() && list.length > 1) {
        list.pop();
        truncated = true;
      }
    }
  }

  // 3) readFirstNodes — never drop the last actionable entry for a reserved critical path
  while (overBudget() && mutable.readFirstNodes.length > 1) {
    if (!popNonCritical(mutable.readFirstNodes)) break;
    truncated = true;
  }

  // Deferred likely trims: replayed once, only while the pack is still over budget, recording their omissions at their
  // original logical position (see recordTruncated) before each later size check.
  if (likelyDeferred && mutable.taskVerification && overBudget()) {
    replayInsertAt = replayPrefixLength;
    trimLikelyLists(mutable.taskVerification);
    replayInsertAt = undefined;
  }

  // Success only when the finalized rendering fits; never an oversized pack and never a sliced document.
  const final = finalize();
  const measured = render(final).length;
  if (measured > budget) {
    throw new GraphContextBudgetError(budget, measured, representation);
  }
  return final;
}

/**
 * Seed terms for a goal pack that also builds the verification lists: an incidental prose request for tests is dropped
 * (withoutIncidentalTestRequest) unless the remaining terms give no lens-eligible candidate positive lexical relevance under
 * the shared index's global weights. Mode/intent boosts, metadata and orientation fallback are not evidence here.
 */
function selectVerificationSeedTerms(
  goal: string | undefined,
  seedTerms: string[],
  termIndex: ContextTermIndex,
  candidates: readonly UnifiedCodeGraphNode[]
): string[] {
  return [...withoutIncidentalTestRequest(goal, seedTerms, (retained) => {
    const weights = weighContextTerms(termIndex, retained);
    return candidates.some((node) => scoreContextNode(termIndex, node, weights).score > 0);
  })];
}

export function buildGraphAgentContextPack(
  graph: UnifiedCodeGraph,
  options: GraphAgentContextPackOptions = {}
): GraphAgentContextPack {
  const budget = options.budget ?? DEFAULT_CONTEXT_BUDGET;
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new RangeError(`Context budget must be a positive safe integer number of characters; received ${String(budget)}.`);
  }
  const workspaceRoot = options.redactRoot
    ? safeText(graph.workspaceRoot, graph.workspaceRoot, 120)
    : (options.workspaceRoot ?? graph.workspaceRoot);
  const goal = options.goal?.trim() ? safeText(options.goal.trim(), graph.workspaceRoot, 500) : undefined;
  // Context scope: a supplied goal is matched across the whole graph unless the caller chose a lens, so a named
  // implementation is not excluded only by folder layout (an inferred tests-only lens had hidden src/ symbols). Without a
  // goal the recommended orientation lens is kept. The reported lens, scoped counts and query hints follow this lens.
  const lens = options.lens ?? (goal ? "all" : recommendPrimaryGraphLens(graph, options.kernelProfile));
  const requestedIntent: ContextTaskIntent = options.intent ?? "auto";
  const inferredIntent = classifyGoalTaskIntent(goal, options.queryMode ?? "balanced");
  const forced = contextIntentToGoalIntent(requestedIntent);
  const resolvedIntent: GoalTaskIntent = forced ?? inferredIntent;
  const intentSource: "explicit" | "inferred" = forced ? "explicit" : "inferred";
  // Map context intent to query surface mode without overloading unrelated --mode when intent is explicit.
  const queryMode: GraphQueryIntentMode = forced
    ? (resolvedIntent === "docs" ? "docs" : resolvedIntent === "graph" ? "balanced" : "code")
    : (options.queryMode ?? "balanced");
  const focusQuery = goal ?? "entrypoint main service controller";
  const tokens = tokenizeGoal(goal);
  // Path scoring (intent path boosts and critical-path reservations) uses the verification plan's terms, without
  // function words or repeats; doc-section scoring below keeps the raw goal tokens.
  const pathTerms = extractContextPathTerms(goal);
  // Goal seeds use the context seed terms (no function words, repeats or stray short words); the sanitized goal stays the
  // query text for mode and shape inference. Without a goal the default focus query keeps the default tokenizer.
  // A goal's seeds are also file-diverse: before the five-seed cap each source file's best-ranked node is admitted first, so
  // one file's symbols cannot take every slot while other files match; spare slots keep the rank order. Without a goal the
  // orientation query keeps the rank-order cap.
  const seedTerms = goal ? extractContextSeedTerms(goal) : undefined;
  // A goal's relevance is context-weighted visible-term matching (graphContextTermMatch.ts): one transient index over this
  // graph, shared by the seeds and the path-ranked likely files/tests below. Goal-less packs keep the substring scorer.
  // Exclude dependency placeholders before ranking, not after the seed cap. Keep the
  // original graph (including external edges) for diagnostics and navigation.
  const externalIds = new Set(graph.nodes.filter(isExternalContextNode).map((node) => node.id));
  const candidates = externalIds.size === 0 ? graph : {
    ...graph,
    nodes: graph.nodes.filter((node) => !externalIds.has(node.id)),
    edges: graph.edges.filter((edge) => !externalIds.has(edge.sourceNodeId) && !externalIds.has(edge.targetNodeId)),
  };
  const termIndex = goal ? buildContextTermIndex(candidates.nodes) : undefined;
  // With the verification projection (a separate likely-tests list), an incidental prose request for tests is not
  // implementation-topic evidence for the seeds; without that projection the seeds keep every term.
  const querySeedTerms = seedTerms && termIndex && options.includeVerification
    ? selectVerificationSeedTerms(goal, seedTerms, termIndex, lens === "all" ? candidates.nodes : filterUnifiedGraphByLens(candidates, lens).nodes)
    : seedTerms;
  const queryResult = queryUnifiedCodeGraph(candidates, focusQuery, {
    budget: 16,
    intentMode: queryMode,
    lens,
    ...(querySeedTerms
      ? { seedTerms: querySeedTerms, seedSelection: "file-diverse" as const, seedScoring: "context-weighted" as const, termIndex }
      : {}),
  });

  const codeContext = buildAgentCodeContextSlice(graph, {
    focusQuery: goal,
    nodeBudget: 16,
    edgeBudget: 12,
    kernelProfile: options.kernelProfile,
    workspaceRoot: graph.workspaceRoot,
  });

  const fusion = evaluateOagFusionChecks({
    graph,
    kernelProfile: options.kernelProfile,
    handoffFreshness: options.handoffFreshness,
  });

  const scopedGraph = filterUnifiedGraphByLens(graph, lens);
  const hubs = buildGraphCommunityHubSummaries(graph, { mergeThinForPresentation: true, limit: 6 });
  const docsHubs = buildDocsHubSummaries(graph, 6);
  const docsLinked = buildDocsLinkedToCodeSummaries(graph, 6);

  const docSections = graph.nodes
    .filter((node) => node.kind === "doc_section")
    .map((node) => ({ node, score: scoreDocSectionForQuery(node, tokens) }))
    .filter((entry) => entry.score > 0 || tokens.length === 0)
    .sort((left, right) => right.score - left.score || left.node.label.localeCompare(right.node.label))
    .slice(0, 6)
    .map((entry) => entry.node);

  // Start guidance is query-independent orientation. A supplied goal whose query produced seeds gets a read-first list
  // composed from those seeds alone; guidance is added only when the sanitized goal is absent or the query result's own
  // seed list (before the orientation fallback below) is empty. The goal's wording is never classified.
  const includeStartGuidance = !goal || queryResult.seeds.length === 0;
  const seedNodes = queryResult.seeds.length > 0
    ? queryResult.seeds
    : rankStartGuidanceNodes(candidates.nodes, { queryMode }).slice(0, 6);
  const guidanceNodes = includeStartGuidance ? getStartGuidanceReadFirstNodes(candidates, 12, { queryMode }) : [];
  const guidanceEntries = guidanceNodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    label: safeText(node.label, graph.workspaceRoot, 240),
    path: node.path ? safeText(node.path, graph.workspaceRoot, 500) : undefined,
  }));
  const seedEntries = seedNodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    label: safeText(node.label, graph.workspaceRoot, 240),
    path: node.path ? safeText(node.path, graph.workspaceRoot, 500) : undefined,
  }));
  let readFirst = attachRetrievalIdsToNodes(
    orderReadFirstNodesByQueryMode(queryMode, seedEntries, guidanceEntries).slice(0, 12)
  );

  // Boost graph-indexed paths that score highly for the resolved intent (security set, etc.).
  if (resolvedIntent === "security" || resolvedIntent === "backend" || resolvedIntent === "tests") {
    const boosted = candidates.nodes
      .filter((node) => ["code_file", "test", "config_file"].includes(node.kind))
      .map((node) => {
        const path = node.path;
        if (!path) return undefined;
        const score = scorePathForGoalIntent(path, resolvedIntent, pathTerms);
        if (score < 8) return undefined;
        return {
          id: node.id,
          kind: node.kind,
          label: safeText(node.label, graph.workspaceRoot, 240),
          path: safeText(path, graph.workspaceRoot, 500),
          score,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));
    const merged = attachRetrievalIdsToNodes([
      ...boosted.map(({ id, kind, label, path }) => ({ id, kind, label, path })),
      ...readFirst,
    ]);
    readFirst = uniqueById(merged).slice(0, 16);
  }

  const risks: string[] = [];
  if (options.handoffFreshness?.isStale) {
    risks.push("GRAPH_REPORT.md or .oag/graph.json may be stale — run graph:export or graph:update.");
  }
  for (const check of fusion.checks.filter((entry) => entry.severity === "fail" || entry.severity === "warn").slice(0, 6)) {
    risks.push(`[${check.severity}] ${check.title}: ${safeText(check.detail, graph.workspaceRoot, 240)}`);
  }
  for (const row of codeContext.ecosystemSupport ?? []) {
    if (row.tier === "T2" || row.tier === "T3") {
      risks.push(`${row.scannerId} is ${row.tier}: ${row.limitation}`);
    }
  }
  const docLinkHygiene = summarizeDocLinkHygiene(graph);
  const docLinkRepair = summarizeDocLinkRepair(graph);
  if (docLinkHygiene.brokenCount > 0) {
    const reasonSummary = Object.entries(docLinkRepair.byReason)
      .filter(([, count]) => count > 0)
      .map(([reason, count]) => `${reason}=${count}`)
      .join(", ");
    risks.push(`Broken doc links: ${docLinkHygiene.brokenCount}${reasonSummary ? ` (${reasonSummary})` : ""}`);
    risks.push(`Reproduce doc repairs: npm run graph:docs:check -- --workspace "<workspace>" --suggest`);
  }
  for (const proposal of docLinkRepair.topSuggestions.slice(0, 3)) {
    const location = proposal.line ? `${proposal.sourcePath}:${proposal.line}` : proposal.sourcePath;
    const target = proposal.recommended?.targetPath
      ? `${proposal.recommended.targetPath}${proposal.recommended.anchor ? `#${proposal.recommended.anchor}` : ""}`
      : proposal.explanation;
    risks.push(`Doc repair ${location}: ${target}`);
  }
  if (docLinkRepair.topSuggestions.length === 0) {
    for (const entry of docLinkHygiene.diagnostics.slice(0, 2)) {
      const location = entry.line ? `${entry.sourcePath}:${entry.line}` : entry.sourcePath;
      risks.push(`Broken doc link at ${location}: ${entry.rawTarget}`);
    }
  }

  const seedLabels = readFirst.map((node) => node.label);
  const relevantDocPaths = [
    ...docSections.map((section) => section.path ?? section.label),
    ...docsHubs.slice(0, 3).map((hub) => hub.path),
    ...docsLinked.slice(0, 2).map((link) => link.docPath ?? link.docLabel),
  ].filter((path): path is string => Boolean(path));
  const contextNoise = evaluateContextNoise(graph, options.contextNoiseDiagnostics ?? {});
  // Cap stale plan influence in relevantDocs (Slice 5A).
  const staleNoisePaths = new Set(
    contextNoise.noiseItems
      .filter((item) => item.kind === "stale_plan" && item.severity === "high")
      .map((item) => item.path)
      .filter((path): path is string => Boolean(path))
      .map(normalizeContextPath)
  );
  const taskVerification = options.includeVerification
    ? buildTaskVerificationPlan({
      graph,
      goal,
      queryMode,
      metadata: options.harnessMetadata,
      readFirstPaths: readFirst.map((node) => node.path).filter((path): path is string => Boolean(path)),
      relevantDocPaths,
      forcedGoalIntent: resolvedIntent,
      intentHint: contextIntentToVerificationHint(requestedIntent === "auto" ? resolvedIntent : requestedIntent),
      ...(termIndex ? { pathScoring: "context-weighted" as const, termIndex } : {}),
    })
    : undefined;

  const coverageWarnings: ContextCoverageWarning[] = [];
  for (const item of contextNoise.noiseItems.filter((entry) => entry.kind === "stale_plan" && entry.severity === "high")) {
    coverageWarnings.push({
      severity: "hard",
      code: "stale_handoff_high_noise",
      path: item.path,
      detail: item.detail,
      suggestion: "Do not treat stale root PLAN/handoff files as authority over source and focused tests.",
    });
  }
  if (options.scanPolicyDiagnostics?.coverage) {
    for (const entry of options.scanPolicyDiagnostics.coverage) {
      if (!entry.hardWarning && entry.status !== "excluded" && entry.status !== "truncated") continue;
      if (entry.status === "excluded" || entry.hardWarning) {
        coverageWarnings.push({
          severity: "hard",
          code: `scan_policy_${entry.reasonCode}`,
          path: entry.path,
          kind: entry.kind,
          detail: `Task-critical ${entry.kind}${entry.path ? ` (${entry.path})` : ""} was excluded by scan policy: ${entry.detail}`,
          suggestion:
            entry.reasonCode === "dockerignore"
              ? "Omit dockerignore from --ignore-sources (default) or add a bounded --include for the path."
              : entry.reasonCode === "explicit_exclude"
                ? "Remove the matching --exclude or narrow it."
                : "Adjust scan policy includes/ignore-sources and re-run graph:export --refresh.",
        });
      } else if (entry.status === "truncated") {
        coverageWarnings.push({
          severity: "hard",
          code: "scan_breaker_truncated",
          path: entry.path,
          kind: entry.kind,
          detail: entry.detail,
        });
      }
    }
  }

  // Warn-level (not hard): recorded unresolved references limit the dependency picture of specific
  // files; they do not make the rest of the graph unusable, so status stays ready.
  const dependencyEvidence = buildDependencyEvidence(graph);
  if (dependencyEvidence.status === "unresolved_recorded") {
    coverageWarnings.push({
      severity: "warn",
      code: "unresolved_dependencies_recorded",
      detail: `${describeUnresolvedOccurrences(dependencyEvidence)}; the graph has no edge for them, so the dependency picture of those files is incomplete. See dependencyEvidence.`,
    });
  }
  // Independent of the status above: unknown results must stay visible even when known evidence exists.
  if (dependencyEvidence.filesWithUnknownResult > 0) {
    coverageWarnings.push({
      severity: "info",
      code: "dependency_result_unknown",
      detail: `${describeUnknownResults(dependencyEvidence)}; unresolved totals are lower bounds. See dependencyEvidence.unknownFiles.`,
    });
  }

  const reservedCriticalPaths = new Set<string>();
  if (taskVerification) {
    for (const path of [...taskVerification.likelyFiles, ...taskVerification.likelyTests]) {
      if (scorePathForGoalIntent(path, resolvedIntent, pathTerms) >= 8) {
        reservedCriticalPaths.add(normalizeContextPath(path));
      }
    }
  }
  for (const node of readFirst) {
    if (node.path && scorePathForGoalIntent(node.path, resolvedIntent, pathTerms) >= 10) {
      reservedCriticalPaths.add(normalizeContextPath(node.path));
    }
  }

  let status: GraphAgentContextPack["status"] = "graph_context_ready";
  if (coverageWarnings.some((warning) => warning.severity === "hard")) {
    status = "graph_context_needs_attention";
  }

  // Keep counts internal and preserve the original row order (also the tie-breaker).
  const supportRows = buildEcosystemSupportMatrix({ graph, kernelProfile: options.kernelProfile });
  const preferredSupportRowIndex = supportRows.reduce(
    (best, row, index) => row.indexedFileCount > supportRows[best]!.indexedFileCount ? index : best,
    0
  );
  const pack: GraphAgentContextPack = {
    status,
    workspaceRoot: safeText(workspaceRoot, graph.workspaceRoot, 500),
    goal,
    requestedIntent,
    resolvedIntent,
    intentSource,
    lens,
    generatedAt: graph.generatedAt,
    fromCache: true,
    budget,
    estimatedSize: 0,
    truncated: codeContext.truncated,
    reservedCriticalPaths: [...reservedCriticalPaths].sort().slice(0, 32),
    coverageWarnings: coverageWarnings.length > 0 ? coverageWarnings : undefined,
    workspaceSummary: {
      nodeCount: scopedGraph.nodes.length,
      edgeCount: scopedGraph.edges.length,
      symbolCount: graph.nodes.filter((node) => node.kind === "symbol").length,
      docFileCount: graph.nodes.filter((node) => node.kind === "doc_file").length,
      primaryLens: codeContext.primaryLens as GraphTaskLensId,
    },
    supportMatrix: supportRows.map(toAgentEcosystemSupportRow),
    analyzers: graph.analyzers,
    graphFreshness: options.handoffFreshness ?? { detail: "No handoff freshness data available." },
    readFirstNodes: readFirst,
    communities: hubs.map((hub) => ({
      label: safeText(hub.label, graph.workspaceRoot, 240),
      hubSummary: safeText(hub.hubSummary, graph.workspaceRoot, 500),
      retrievalId: encodeOagRetrievalId("community", hub.id),
    })),
    relevantDocs: [
      ...docSections.map((section) => ({
        path: safeText(section.path ?? section.label, graph.workspaceRoot, 500),
        label: safeText(section.label, graph.workspaceRoot, 240),
        retrievalId: encodeOagRetrievalId("doc", section.id),
      })),
      ...docsHubs.slice(0, 3).map((hub) => ({
        path: safeText(hub.path, graph.workspaceRoot, 500),
        label: safeText(hub.label, graph.workspaceRoot, 240),
        retrievalId: encodeOagRetrievalId("doc", hub.path),
      })),
      ...docsLinked.slice(0, 2).map((link) => ({
        path: safeText(link.docPath ?? link.docLabel, graph.workspaceRoot, 500),
        label: safeText(`${link.docLabel} → ${link.targetLabel}`, graph.workspaceRoot, 240),
        retrievalId: encodeOagRetrievalId("node", link.targetLabel),
      })),
    ]
      .filter((doc) => {
        const path = normalizeContextPath(doc.path);
        // Cap high-severity stale plans: at most one, never first-ranked for security work.
        if (staleNoisePaths.has(path) && (resolvedIntent === "security" || resolvedIntent === "backend")) {
          return false;
        }
        return true;
      })
      .slice(0, 8),
    likelyEntrypoints: buildGraphGodNodeSummaries(graph, 4).flatMap((godNode) =>
      [...godNode.topSymbols.slice(0, 1), ...godNode.topFiles.slice(0, 1)]
        .map((entry) => safeText(entry, graph.workspaceRoot, 240))
    ).filter((value, index, array) => array.indexOf(value) === index).slice(0, 4),
    suggestedQueries: buildSuggestedQueries(goal, lens, seedLabels),
    suggestedPaths: buildSuggestedPaths(seedLabels),
    provenanceSummary: {
      hardFailCount: fusion.hardFailCount,
      warnCount: fusion.warnCount,
      ok: fusion.ok,
    },
    risks: risks.slice(0, 8),
    retrievalHints: [
      "Use graph:retrieve --id <oag-id> for deeper neighborhoods without source bodies.",
      "Prefer .oag/graph.json and GRAPH_REPORT.md before broad repo scanning.",
      "Run graph:check --mode hard before trusting semantic claims.",
    ],
    queryEntryPoints: buildWorkspaceGraphQueryEntryPoints({
      workspaceRoot: safeText(workspaceRoot, graph.workspaceRoot, 500),
      lens,
    }),
    queryIntent: queryResult.intent,
    taskVerification,
    contextNoise,
    dependencyEvidence,
  };

  const render = options.renderForBudget ?? ((candidate: GraphAgentContextPack) => JSON.stringify(candidate));
  return enforceBudget(pack, budget, reservedCriticalPaths, preferredSupportRowIndex, render, options.budgetRepresentation ?? "compact JSON");
}

type ReadFirstEntry = {
  id: string;
  kind: string;
  label: string;
  path?: string;
};

function orderReadFirstNodesByQueryMode(
  queryMode: GraphQueryIntentMode,
  seedEntries: ReadFirstEntry[],
  codeEntries: ReadFirstEntry[]
): ReadFirstEntry[] {
  if (queryMode === "balanced") {
    return uniqueById([...codeEntries, ...seedEntries]);
  }

  const docs = [...seedEntries, ...codeEntries].filter((entry) => isGraphDocSurfaceKind(entry.kind as never));
  const code = [...seedEntries, ...codeEntries].filter((entry) => isGraphCodeSurfaceKind(entry.kind as never));
  const other = [...seedEntries, ...codeEntries].filter(
    (entry) => !isGraphDocSurfaceKind(entry.kind as never) && !isGraphCodeSurfaceKind(entry.kind as never)
  );

  if (queryMode === "docs") {
    return uniqueById([...docs, ...code, ...other]);
  }
  return uniqueById([...code, ...docs, ...other]);
}

function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

/** Repository text as an inert inline code span (no backtick breakout, no line breaks). */
function markdownCode(value: string) {
  return `\`${value.replace(/`/g, "'").replace(/[\r\n]+/g, " ")}\``;
}

function renderDependencyEvidenceMarkdown(evidence: GraphContextDependencyEvidence | undefined): string[] {
  if (!evidence) return [];
  const lines = ["## Dependency resolution evidence", `- Scope: indexed graph. Status: ${markdownCode(evidence.status)}.`];
  if (evidence.status === "unresolved_recorded") {
    lines.push(`- ${describeUnresolvedOccurrences(evidence)}; the graph has no edge for them.`);
    for (const file of evidence.files) {
      const count = file.unresolvedOccurrences === null ? "unknown number of" : String(file.unresolvedOccurrences);
      const preview = file.specifierPreview ? `; specifier preview (not an exact list): ${markdownCode(file.specifierPreview)}` : "";
      lines.push(`- ${markdownCode(file.path)}: ${count} unresolved occurrence(s)${preview}`);
    }
    const omitted = evidence.omittedFileCount + evidence.detailOmittedByBudget;
    if (omitted > 0) {
      lines.push(`- ${omitted} more file(s) omitted from this list (${evidence.omittedFileCount} over the detail cap, ${evidence.detailOmittedByBudget} for the context budget); the counts above include them.`);
    }
  } else if (evidence.status === "no_unresolved_recorded") {
    lines.push(`- No unresolved relative imports recorded; ${evidence.filesWithRecordedZero} file(s) recorded an explicit zero.`);
  } else if (evidence.status === "not_recorded") {
    lines.push("- No dependency-resolution metadata recorded in this graph; resolution state is unknown.");
  }
  // Unknown results are reported in every status, next to any known evidence.
  if (evidence.filesWithUnknownResult > 0) {
    lines.push(`- ${describeUnknownResults(evidence)}; unresolved totals above are lower bounds.`);
    for (const file of evidence.unknownFiles) {
      lines.push(`- ${markdownCode(file.path)}: unknown (${markdownCode(file.reason)})`);
    }
    const omittedUnknown = evidence.unknownOmittedFileCount + evidence.unknownDetailOmittedByBudget;
    if (omittedUnknown > 0) {
      lines.push(`- ${omittedUnknown} more unknown-result file(s) omitted from this list (${evidence.unknownOmittedFileCount} over the detail cap, ${evidence.unknownDetailOmittedByBudget} for the context budget).`);
    }
  }
  lines.push("- Recorded scanner observations, not a completeness certificate; unresolved does not establish why a reference failed to resolve.", "");
  return lines;
}

export function renderGraphAgentContextMarkdown(pack: GraphAgentContextPack): string {
  const hardWarnings = (pack.coverageWarnings ?? []).filter((warning) => warning.severity === "hard");
  const unresolvedRecorded = pack.dependencyEvidence?.status === "unresolved_recorded";
  const lines = [
    "# OAG Agent Context Pack",
    "",
    `Workspace: \`${pack.workspaceRoot}\``,
    pack.goal ? `Goal: ${pack.goal}` : undefined,
    `Status: \`${pack.status}\``,
    `Intent: requested=\`${pack.requestedIntent}\` resolved=\`${pack.resolvedIntent}\` (${pack.intentSource})`,
    `Lens: \`${pack.lens}\``,
    `Generated: ${pack.generatedAt}`,
    pack.truncated ? `Truncated: yes (budget ${pack.budget} chars)` : undefined,
    unresolvedRecorded
      ? `Dependency evidence: ${describeUnresolvedOccurrences(pack.dependencyEvidence)} (see "Dependency resolution evidence").`
      : undefined,
    (pack.dependencyEvidence?.filesWithUnknownResult ?? 0) > 0
      ? `Dependency evidence: ${describeUnknownResults(pack.dependencyEvidence)} (see "Dependency resolution evidence").`
      : undefined,
    "",
    ...(hardWarnings.length > 0
      ? [
        "## HARD WARNINGS — coverage / policy / noise",
        ...hardWarnings.map((warning) =>
          `- **${warning.code}**${warning.path ? ` (\`${warning.path}\`)` : ""}: ${warning.detail}${
            warning.suggestion ? ` — ${warning.suggestion}` : ""
          }`
        ),
        "",
      ]
      : []),
    "## Read first",
    ...(pack.readFirstNodes.length > 0
      ? pack.readFirstNodes.map(
        (node) => `- [${node.kind}] ${node.label}${node.path ? ` (\`${node.path}\`)` : ""} — \`${node.retrievalId}\``
      )
      : ["- No read-first nodes available."]),
    "",
    "## Communities",
    ...(pack.communities.length > 0
      ? pack.communities.map((hub) => `- ${hub.label}: ${hub.hubSummary} (\`${hub.retrievalId}\`)`)
      : ["- No community hubs indexed."]),
    "",
    "## Suggested commands",
    `- ${pack.queryEntryPoints.queryHint}`,
    `- ${pack.queryEntryPoints.pathHint}`,
    `- ${pack.queryEntryPoints.explainHint}`,
    "",
    "## Risks",
    ...(pack.risks.length > 0
      ? pack.risks.map((risk) => `- ${risk}`)
      : [unresolvedRecorded
        ? "- No other risks flagged; recorded unresolved dependencies are listed under Dependency resolution evidence."
        : "- No active risks flagged."]),
    "",
    ...renderDependencyEvidenceMarkdown(pack.dependencyEvidence),
    "## Retrieval",
    ...pack.retrievalHints.map((hint) => `- ${hint}`),
    "",
    ...formatGraphContextNoiseMarkdown(pack.contextNoise),
    ...(pack.taskVerification
      ? [
        "## Verification plan",
        `- Goal intent: ${pack.taskVerification.goalIntent}`,
        `- Confidence: ${pack.taskVerification.verificationPlan.confidence}`,
        "",
        "### Before editing",
        ...(pack.taskVerification.verificationPlan.beforeEditing.length > 0
          ? pack.taskVerification.verificationPlan.beforeEditing.map((command) => `- \`${command}\``)
          : ["- No before-editing commands matched this goal."]),
        "",
        "### After editing",
        ...(pack.taskVerification.verificationPlan.afterEditing.length > 0
          ? pack.taskVerification.verificationPlan.afterEditing.map((command) => `- \`${command}\``)
          : ["- No after-editing commands matched this goal."]),
        "",
        "### Fallback",
        ...(pack.taskVerification.verificationPlan.fallback.length > 0
          ? pack.taskVerification.verificationPlan.fallback.map((command) => `- \`${command}\``)
          : ["- No fallback commands discovered."]),
        "",
        "### Likely files and tests",
        ...(pack.taskVerification.likelyFiles.length > 0
          ? pack.taskVerification.likelyFiles.map((file) => `- \`${file}\``)
          : ["- No goal-matched files indexed."]),
        ...(pack.taskVerification.likelyTests.length > 0
          ? pack.taskVerification.likelyTests.map((file) => `- test: \`${file}\``)
          : []),
        "",
      ]
      : []),
  ].filter((line): line is string => line !== undefined);

  return `${lines.join("\n")}\n`;
}
