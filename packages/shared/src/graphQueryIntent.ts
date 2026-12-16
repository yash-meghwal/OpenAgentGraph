import type { UnifiedCodeGraphNode } from "./codeGraph.js";
import {
  buildContextTermIndex,
  compareContextNodeIdentity,
  scoreContextNode,
  weighContextTerms,
  type ContextTermIndex,
  type GraphContextScoring,
} from "./graphContextTermMatch.js";
import { isDocsOrientedQuery, scoreDocSectionForQuery } from "./graphDocs.js";
import { scoreGraphPathSeedNodeForQuery, tokenizeGraphPathSeedQuery } from "./graphPathSeedResolution.js";

export type GraphQueryIntentMode = "balanced" | "code" | "docs";

export type GraphQueryShape = "code_oriented" | "docs_oriented" | "ambiguous";

export const GRAPH_QUERY_INTENT_MODES = new Set<GraphQueryIntentMode>(["balanced", "code", "docs"]);

const CODE_SURFACE_KINDS = new Set<UnifiedCodeGraphNode["kind"]>([
  "symbol",
  "code_file",
  "test",
  "route",
  "command",
]);

const DOC_SURFACE_KINDS = new Set<UnifiedCodeGraphNode["kind"]>(["doc_file", "doc_section"]);

const CODE_ORIENTED_QUERY = /\b(fix|change|implement|debug|call|construct|handle|service|controller|class|method|function|adapter|repository)\b/i;
const DOCS_ORIENTED_QUERY = /\b(architecture|contract|guide|how does|how do|why|decision|runbook|readme|overview|handoff|wiki|docs?|documentation)\b/i;

export function parseGraphQueryIntentMode(value: string): GraphQueryIntentMode {
  const normalized = value.trim().toLowerCase();
  if (!GRAPH_QUERY_INTENT_MODES.has(normalized as GraphQueryIntentMode)) {
    throw new Error(`Unknown graph query mode '${value}'. Expected code, docs, or balanced.`);
  }
  return normalized as GraphQueryIntentMode;
}

export function inferGraphQueryShape(query: string): GraphQueryShape {
  const codeOriented = CODE_ORIENTED_QUERY.test(query);
  const docsOriented = DOCS_ORIENTED_QUERY.test(query) || isDocsOrientedQuery(query);
  if (codeOriented && docsOriented) return "ambiguous";
  if (docsOriented) return "docs_oriented";
  if (codeOriented) return "code_oriented";
  return "ambiguous";
}

export function resolveEffectiveGraphQueryIntentMode(
  query: string,
  requestedMode: GraphQueryIntentMode
): GraphQueryIntentMode {
  if (requestedMode !== "balanced") return requestedMode;
  const shape = inferGraphQueryShape(query);
  if (shape === "docs_oriented") return "docs";
  if (shape === "code_oriented") return "code";
  return "balanced";
}

export function isGraphCodeSurfaceKind(kind: UnifiedCodeGraphNode["kind"]) {
  return CODE_SURFACE_KINDS.has(kind);
}

export function isGraphDocSurfaceKind(kind: UnifiedCodeGraphNode["kind"]) {
  return DOC_SURFACE_KINDS.has(kind);
}

export function scoreGraphSeedTextMatch(node: UnifiedCodeGraphNode, tokens: string[]) {
  let score = scoreGraphPathSeedNodeForQuery(node, tokens);
  if (node.kind === "doc_section") {
    score = Math.max(score, scoreDocSectionForQuery(node, tokens));
  }
  return score;
}

function applyGraphQuerySeedBoost(
  node: UnifiedCodeGraphNode,
  query: string,
  rawScore: number,
  effectiveMode: GraphQueryIntentMode
) {
  if (rawScore <= 0) return rawScore;
  if (effectiveMode === "docs" && isGraphDocSurfaceKind(node.kind)) {
    return rawScore + 40;
  }
  if (effectiveMode === "balanced" && isDocsOrientedQuery(query) && isGraphDocSurfaceKind(node.kind)) {
    return rawScore + 40;
  }
  return rawScore;
}

function compareGraphQueryIntentRankedCandidates(
  left: GraphQueryIntentRankedCandidate,
  right: GraphQueryIntentRankedCandidate,
  effectiveMode: GraphQueryIntentMode
) {
  const surfaceRank = (candidate: GraphQueryIntentRankedCandidate) => {
    if (!candidate.queryRelevant) return 3;
    if (effectiveMode === "code") {
      if (isGraphCodeSurfaceKind(candidate.node.kind)) return 0;
      if (isGraphDocSurfaceKind(candidate.node.kind)) return 1;
      return 2;
    }
    if (effectiveMode === "docs") {
      if (isGraphDocSurfaceKind(candidate.node.kind)) return 0;
      if (isGraphCodeSurfaceKind(candidate.node.kind)) return 1;
      return 2;
    }
    return 0;
  };
  const rankDifference = surfaceRank(left) - surfaceRank(right);
  if (rankDifference !== 0) {
    return rankDifference;
  }
  return right.score - left.score || left.node.label.localeCompare(right.node.label);
}

export function preferredGraphQueryNodeKinds(mode: GraphQueryIntentMode): UnifiedCodeGraphNode["kind"][] {
  if (mode === "code") {
    return ["symbol", "code_file", "test", "route", "command", "community"];
  }
  if (mode === "docs") {
    return ["doc_section", "doc_file", "community"];
  }
  return ["symbol", "doc_section", "code_file", "doc_file", "test", "route", "command", "community"];
}

export function scoreGraphNodeForQueryIntent(
  node: UnifiedCodeGraphNode,
  query: string,
  baseScore: number,
  effectiveMode: GraphQueryIntentMode,
  /** The lexical terms behind baseScore; omitted means the query's default tokens. */
  terms?: readonly string[]
) {
  const penalties: string[] = [];
  let score = baseScore;
  if (baseScore <= 0) {
    return { score, penalties };
  }
  const label = `${node.label} ${node.path ?? ""}`.toLowerCase();
  const tokens = terms ? [...terms] : tokenizeGraphPathSeedQuery(query);

  if (effectiveMode === "code") {
    if (isGraphCodeSurfaceKind(node.kind) && baseScore > 0) score += 20;
    if (isGraphDocSurfaceKind(node.kind)) {
      score -= 30;
      penalties.push("doc_surface_penalty");
    }
    if (node.kind === "community" && /\bdocs?\b/i.test(node.label)) {
      score -= 15;
      penalties.push("documentation_community_penalty");
    }
  } else if (effectiveMode === "docs") {
    if (isGraphDocSurfaceKind(node.kind)) score += 25;
    if (isGraphCodeSurfaceKind(node.kind)) score += 5;
  } else {
    const shape = inferGraphQueryShape(query);
    if (isGraphCodeSurfaceKind(node.kind)) score += shape === "docs_oriented" ? 6 : 12;
    if (isGraphDocSurfaceKind(node.kind)) score += shape === "code_oriented" ? 2 : 10;
    if (shape !== "docs_oriented" && isGraphDocSurfaceKind(node.kind)) {
      score -= 10;
      penalties.push("doc_surface_balanced_penalty");
    }
    const repeatedKeywordOnly = tokens.length > 0
      && tokens.every((token) => label.includes(token))
      && !/(class|interface|service|controller|section|guide|architecture)/i.test(node.label);
    if (repeatedKeywordOnly) {
      score -= 6;
      penalties.push("keyword_only_penalty");
    }
  }

  return { score: Math.max(1, score), penalties };
}

/** The exact single-word request terms of the incidental test-request rule (lowercase; no stemming). */
const TEST_REQUEST_TERMS: ReadonlySet<string> = new Set(["test", "tests"]);
const TEST_REQUEST_EDGE_LEADING = /^[([{<]+/;
const TEST_REQUEST_EDGE_TRAILING = /[\])}>,;:!?.]+$/;
/** Backtick or matching-quote spans, which may contain whitespace (`test === retry`). */
const TEST_REQUEST_CODE_SPAN = /`[^`]*`|"[^"]*"|'[^']*'/g;
const TEST_REQUEST_QUOTE_OR_BACKTICK = /[`'"]/;

function containsTestRequestToken(text: string): boolean {
  return text.toLowerCase().split(/[^a-z0-9]+/).some((token) => TEST_REQUEST_TERMS.has(token));
}

/**
 * Implementation-topic evidence terms for a graph:context goal that also builds the verification lists. A goal that asks for
 * tests in prose ("... and which tests cover it?") is not describing the implementation, so the exact single-word terms
 * "test" and "tests" are dropped when every occurrence is that bare prose word (edge punctuation trimmed). They are kept
 * when any occurrence is inside a backtick or quote span (also across whitespace), next to an unbalanced quote or backtick,
 * or in a compound, filename or path chunk (e2e-test, test_utils, tests/a.test.ts); and they are kept when nothing else
 * would remain or `retainedTermsHaveEvidence` rejects the remaining terms (callers check their actual candidates). Pure:
 * nothing is mutated, and the input array is returned when nothing is dropped. English/ASCII heuristic: "spec"/"specs",
 * "tested"/"testing" and multi-word phrase terms are never dropped.
 */
export function withoutIncidentalTestRequest(
  goal: string | undefined,
  terms: readonly string[],
  retainedTermsHaveEvidence: (retained: readonly string[]) => boolean = () => true
): readonly string[] {
  if (!goal?.trim() || !terms.some((term) => TEST_REQUEST_TERMS.has(term))) return terms;
  for (const span of goal.match(TEST_REQUEST_CODE_SPAN) ?? []) {
    if (containsTestRequestToken(span)) return terms;
  }
  let incidental = false;
  for (const chunk of goal.replace(TEST_REQUEST_CODE_SPAN, " ").split(/\s+/)) {
    if (!chunk || !containsTestRequestToken(chunk)) continue;
    if (TEST_REQUEST_QUOTE_OR_BACKTICK.test(chunk)) return terms;
    const bare = chunk.replace(TEST_REQUEST_EDGE_LEADING, "").replace(TEST_REQUEST_EDGE_TRAILING, "");
    if (!TEST_REQUEST_TERMS.has(bare.toLowerCase())) return terms;
    incidental = true;
  }
  if (!incidental) return terms;
  const kept = terms.filter((term) => !TEST_REQUEST_TERMS.has(term));
  return kept.length > 0 && retainedTermsHaveEvidence(kept) ? kept : terms;
}

export interface GraphQueryIntentRankedCandidate {
  node: UnifiedCodeGraphNode;
  score: number;
  baseScore: number;
  queryRelevant: boolean;
  penalties: string[];
}

export function rankGraphNodesForQueryIntent(
  nodes: UnifiedCodeGraphNode[],
  query: string,
  requestedMode: GraphQueryIntentMode,
  /**
   * Optional lexical terms replacing the query tokenizer for relevance and the term-dependent penalty (context goals).
   * Omitted: the default tokenizer. An empty list means no lexical evidence (nothing is relevant), never a fallback.
   * The query string still drives mode and shape inference and the docs boost.
   */
  terms?: readonly string[],
  /**
   * Relevance scorer. Omitted or "substring": unchanged. "context-weighted" (graph:context goals only): visible-term
   * matching with per-file specificity weights (graphContextTermMatch.ts) decides relevance and the base score, and the
   * doc-section scorer is not consulted; the mode/surface adjustments then apply unchanged, and ties end with a stable
   * path/ID order.
   */
  scoring: GraphContextScoring = "substring",
  /** Shared per-call index for the weighted scorer; omitted: a local index over `nodes`. */
  termIndex?: ContextTermIndex
) {
  const effectiveMode = resolveEffectiveGraphQueryIntentMode(query, requestedMode);
  const tokens = terms ? [...terms] : tokenizeGraphPathSeedQuery(query);
  if (scoring === "context-weighted") {
    const index = termIndex ?? buildContextTermIndex(nodes);
    const weights = weighContextTerms(index, tokens);
    const weightedRanked = nodes
      .map((node) => {
        const rawScore = scoreContextNode(index, node, weights).score;
        const queryRelevant = rawScore > 0;
        const baseScore = applyGraphQuerySeedBoost(node, query, rawScore, effectiveMode);
        const adjusted = scoreGraphNodeForQueryIntent(node, query, baseScore, effectiveMode, tokens);
        return {
          node,
          score: adjusted.score,
          baseScore,
          queryRelevant,
          penalties: adjusted.penalties,
        };
      })
      .filter((entry) => entry.queryRelevant && entry.score > 0)
      .sort((left, right) => compareGraphQueryIntentRankedCandidates(left, right, effectiveMode)
        || compareContextNodeIdentity(left.node, right.node));
    return { effectiveMode, ranked: weightedRanked };
  }
  const ranked = nodes
    .map((node) => {
      const rawScore = scoreGraphSeedTextMatch(node, tokens);
      const queryRelevant = rawScore > 0;
      const baseScore = applyGraphQuerySeedBoost(node, query, rawScore, effectiveMode);
      const adjusted = scoreGraphNodeForQueryIntent(node, query, baseScore, effectiveMode, tokens);
      return {
        node,
        score: adjusted.score,
        baseScore,
        queryRelevant,
        penalties: adjusted.penalties,
      };
    })
    .filter((entry) => entry.queryRelevant && entry.score > 0)
    .sort((left, right) => compareGraphQueryIntentRankedCandidates(left, right, effectiveMode));

  return { effectiveMode, ranked };
}

export interface GraphQueryIntentSummary {
  requestedMode: GraphQueryIntentMode;
  effectiveMode: GraphQueryIntentMode;
  inferredQueryShape: GraphQueryShape;
  preferredNodeKinds: UnifiedCodeGraphNode["kind"][];
  appliedPenalties: string[];
  fallbackUsed: boolean;
  fallbackReason?: string;
  topSelectionReason: string;
  topResultKinds: UnifiedCodeGraphNode["kind"][];
  codeResultCount: number;
  docResultCount: number;
}

export function buildGraphQueryIntentSummary(input: {
  query: string;
  requestedMode: GraphQueryIntentMode;
  seeds: UnifiedCodeGraphNode[];
  nodes: UnifiedCodeGraphNode[];
  rankedSeeds?: GraphQueryIntentRankedCandidate[];
}): GraphQueryIntentSummary {
  const inferredQueryShape = inferGraphQueryShape(input.query);
  const effectiveMode = resolveEffectiveGraphQueryIntentMode(input.query, input.requestedMode);
  const selectedRanked = input.rankedSeeds ?? [];
  const queryRelevantCode = selectedRanked.filter(
    (entry) => entry.queryRelevant && isGraphCodeSurfaceKind(entry.node.kind)
  );
  const queryRelevantDocs = selectedRanked.filter(
    (entry) => entry.queryRelevant && isGraphDocSurfaceKind(entry.node.kind)
  );
  const codeResults = input.seeds.filter((node) => isGraphCodeSurfaceKind(node.kind));
  const docResults = input.seeds.filter((node) => isGraphDocSurfaceKind(node.kind));
  const top = input.seeds[0];
  const fallbackUsed = input.requestedMode === "code"
    ? queryRelevantCode.length === 0 && queryRelevantDocs.length > 0
    : input.requestedMode === "docs"
      ? queryRelevantDocs.length === 0 && queryRelevantCode.length > 0
      : false;

  let topSelectionReason = "Matched query tokens with intent-aware ranking.";
  if (top) {
    if (effectiveMode === "code" && isGraphCodeSurfaceKind(top.kind)) {
      topSelectionReason = "Code mode prioritized code symbols and source files.";
    } else if (effectiveMode === "docs" && isGraphDocSurfaceKind(top.kind)) {
      topSelectionReason = "Docs mode prioritized documentation sections and files.";
    } else if (effectiveMode === "balanced") {
      topSelectionReason = inferredQueryShape === "ambiguous"
        ? "Balanced mode mixed code and documentation evidence."
        : `Balanced mode inferred ${inferredQueryShape.replace("_", " ")} query shape.`;
    }
  }

  const fallbackReason = fallbackUsed
    ? input.requestedMode === "code"
      ? "No strong code matches; returning documentation as labeled fallback context."
      : "No strong documentation matches; returning code as supporting context."
    : undefined;

  const appliedPenalties = new Set<string>();
  for (const entry of selectedRanked) {
    for (const penalty of entry.penalties) {
      appliedPenalties.add(penalty);
    }
  }
  if (fallbackUsed) {
    appliedPenalties.add("fallback_surface");
  }

  return {
    requestedMode: input.requestedMode,
    effectiveMode,
    inferredQueryShape,
    preferredNodeKinds: preferredGraphQueryNodeKinds(effectiveMode),
    appliedPenalties: [...appliedPenalties],
    fallbackUsed,
    fallbackReason,
    topSelectionReason,
    topResultKinds: input.seeds.slice(0, 5).map((node) => node.kind),
    codeResultCount: codeResults.length,
    docResultCount: docResults.length,
  };
}
