import type { UnifiedCodeGraph } from "./codeGraph.js";
import {
  buildContextTermIndex,
  compareContextOrdinal,
  isExternalContextNode,
  scoreContextPath,
  weighContextTerms,
  type ContextTermIndex,
  type GraphContextScoring,
} from "./graphContextTermMatch.js";
import type { HarnessWorkspaceMetadata } from "./graphHarnessReadiness.js";
import { withoutIncidentalTestRequest, type GraphQueryIntentMode } from "./graphQueryIntent.js";
import {
  buildVerificationMap,
  type GraphVerificationCommand,
  type GraphVerificationMap,
  type VerificationCommandCategory,
  type VerificationCommandConfidence,
} from "./graphVerificationMap.js";

export type GoalTaskIntent =
  | "general"
  | "docs"
  | "graph"
  | "backend"
  | "frontend"
  | "tests"
  | "security"
  | "setup";

/** Explicit context/task intent for graph:context (Slice 5A). */
export type ContextTaskIntent =
  | "auto"
  | "code"
  | "tests"
  | "security"
  | "docs"
  | "setup"
  | "graph"
  | "general";

export const CONTEXT_TASK_INTENTS = new Set<ContextTaskIntent>([
  "auto",
  "code",
  "tests",
  "security",
  "docs",
  "setup",
  "graph",
  "general",
]);

export function parseContextTaskIntent(value: string): ContextTaskIntent {
  const normalized = value.trim().toLowerCase();
  if (!CONTEXT_TASK_INTENTS.has(normalized as ContextTaskIntent)) {
    throw new Error(
      `Unknown --intent value '${value}'. Expected auto, code, tests, security, docs, setup, graph, or general.`
    );
  }
  return normalized as ContextTaskIntent;
}

export function contextIntentToGoalIntent(intent: ContextTaskIntent): GoalTaskIntent | undefined {
  if (intent === "auto") return undefined;
  if (intent === "code") return "backend";
  return intent as GoalTaskIntent;
}

export function contextIntentToVerificationHint(
  intent: ContextTaskIntent | GoalTaskIntent
): import("./graphVerificationMap.js").VerificationIntentHint {
  return intent === "setup" ? "setup" : "default";
}

export interface GraphVerificationPlan {
  beforeEditing: string[];
  afterEditing: string[];
  fallback: string[];
  confidence: VerificationCommandConfidence | "mixed" | "low";
}

export interface BuildTaskVerificationPlanInput {
  graph: UnifiedCodeGraph;
  goal?: string;
  queryMode?: GraphQueryIntentMode;
  metadata?: HarnessWorkspaceMetadata;
  verificationMap?: GraphVerificationMap;
  readFirstPaths?: string[];
  relevantDocPaths?: string[];
  /**
   * Slice 4B intent bridge. When omitted, a narrow bootstrap keyword match on
   * the goal may set setup; otherwise default (install excluded from after-edit).
   */
  intentHint?: import("./graphVerificationMap.js").VerificationIntentHint;
  /** When set, overrides automatic classifyGoalTaskIntent. */
  forcedGoalIntent?: GoalTaskIntent;
  /**
   * Path-ranked likely files/tests scorer. Omitted or "substring": unchanged. "context-weighted" (graph:context goals):
   * visible-term specificity of the candidate path (graphContextTermMatch.ts) plus the unchanged intent boosts/penalties,
   * ordered by score, matched terms, read-first membership (files), then path. Likely files omit an incidental prose request
   * for tests from their terms unless no other goal term matches a candidate path (withoutIncidentalTestRequest); likely
   * tests keep every term. Both modes use the same list eligibility and direct-import pairing rules.
   */
  pathScoring?: GraphContextScoring;
  /** Shared transient index for "context-weighted" scoring; omitted: a local index over `graph`. */
  termIndex?: ContextTermIndex;
}

export interface GraphTaskVerificationSummary {
  likelyFiles: string[];
  likelyTests: string[];
  suggestedCommands: string[];
  docsToCheck: string[];
  riskNotes: string[];
  unsupportedAssumptions: string[];
  verificationPlan: GraphVerificationPlan;
  goalIntent: GoalTaskIntent;
}

/** Docs-writing / documentation-first phrasing (strong). */
const DOCS_WRITING_PHRASE =
  /\b(document|documentation|write\s+(?:the\s+)?docs?|update\s+(?:the\s+)?readme|docs?\s+only|architecture\s+overview\s+doc)\b/i;

/** Security implementation evidence (strong). */
const SECURITY_IMPLEMENTATION =
  /\b(security|ipc|preload|capability|capabilities|sender|symlink|containment|sandbox|csp|permission|permissions|hardening|photo\s+ipc|file-?capability)\b/i;

const SETUP_PHRASE =
  /\b(setup|bootstrap|install\s+deps|onboard|scaffold|getting\s+started\s+install)\b/i;

const GOAL_INTENT_WEIGHTS: Record<Exclude<GoalTaskIntent, "general">, Array<{ re: RegExp; w: number }>> = {
  security: [
    { re: /\bsecurity\b/i, w: 4 },
    { re: /\bipc\b/i, w: 3 },
    { re: /\bpreload\b/i, w: 3 },
    { re: /\bcapability|capabilities\b/i, w: 3 },
    { re: /\bsender\b/i, w: 2 },
    { re: /\bsymlink\b/i, w: 2 },
    { re: /\bcontainment\b/i, w: 2 },
    { re: /\bsandbox|hardening|permission/i, w: 2 },
    { re: /\bfile-?capability\b/i, w: 3 },
  ],
  docs: [
    { re: /\bdocument(?:ation)?\b/i, w: 4 },
    { re: /\breadme\b/i, w: 3 },
    { re: /\bguide\b/i, w: 2 },
    { re: /\bllms\b/i, w: 2 },
    { re: /\bcontributing\b/i, w: 2 },
    // "architecture" alone is weak — only counts lightly without docs-writing phrase
    { re: /\barchitecture\b/i, w: 1 },
    { re: /\bhandoff\b/i, w: 1 },
    { re: /\bdocs?\b/i, w: 2 },
  ],
  graph: [
    { re: /\bgraph\b/i, w: 3 },
    { re: /\boag\b/i, w: 3 },
    { re: /\bfusion\b/i, w: 2 },
    { re: /\bwiki\b/i, w: 1 },
  ],
  backend: [
    { re: /\bbackend\b/i, w: 3 },
    { re: /\bserver\b/i, w: 2 },
    { re: /\bapi\b/i, w: 2 },
    { re: /\bcontroller|middleware|service\b/i, w: 1 },
    { re: /\bimplement|implementation\b/i, w: 2 },
    { re: /\bhandler|handlers\b/i, w: 2 },
    { re: /\bmain\s+process\b/i, w: 3 },
  ],
  frontend: [
    { re: /\bfrontend\b/i, w: 3 },
    { re: /\breact|component|xaml|ui\b/i, w: 2 },
  ],
  tests: [
    { re: /\btests?\b/i, w: 2 },
    { re: /\bregression\b/i, w: 2 },
    { re: /\bspec\b/i, w: 1 },
    { re: /\bfixture\b/i, w: 1 },
  ],
  setup: [
    { re: /\bsetup\b/i, w: 3 },
    { re: /\bbootstrap\b/i, w: 3 },
    { re: /\bonboard\b/i, w: 2 },
    { re: /\binstall\b/i, w: 2 },
  ],
};

const CATEGORY_BY_INTENT: Record<GoalTaskIntent, VerificationCommandCategory[]> = {
  general: ["graph_verification", "unit_test", "build", "lint"],
  docs: ["docs_check", "graph_verification", "lint"],
  graph: ["graph_verification", "docs_check"],
  backend: ["unit_test", "build", "typecheck", "lint"],
  frontend: ["unit_test", "build", "lint"],
  tests: ["unit_test", "integration_test", "graph_verification"],
  security: ["unit_test", "build", "lint", "typecheck"],
  setup: ["install", "build", "unit_test"],
};

function tokenizeGoal(goal?: string): string[] {
  if (!goal?.trim()) return [];
  return goal
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2);
}

/**
 * General-English function words removed from natural-language goals before PATH scoring. Fixed list (English/ASCII);
 * tokens of two characters or fewer are already excluded by the length rule, so only longer words are listed. Domain
 * and request words (test, cover, run, first, show, theme, preview, ...) are deliberately absent.
 */
const CONTEXT_PATH_FUNCTION_WORDS = new Set<string>([
  "the", "and", "but", "nor", "yet", "then", "else", "are", "was", "were", "been", "being", "does", "did", "done",
  "has", "have", "had", "having", "can", "could", "shall", "should", "will", "would", "may", "might", "must", "when",
  "where", "which", "who", "whom", "whose", "what", "why", "how", "that", "this", "these", "those", "there", "here",
  "for", "from", "into", "onto", "with", "within", "without", "about", "above", "below", "over", "under", "between",
  "through", "during", "before", "after", "against", "among", "upon", "via", "than", "too", "very", "its", "someone",
  "something", "anyone", "anything", "their", "them", "they", "our", "you", "your", "she", "his", "her",
]);

const EXPLICIT_CHUNK_LEADING = /^[`'"([{<]+/;
const EXPLICIT_CHUNK_TRAILING = /[`'"\])}>,;:!?.]+$/;
/** A name character, "." and a 1-10 character suffix starting with a letter (`notes.txt`, `src/view.ts`). */
const FILENAME_SUFFIX = /[A-Za-z0-9_]\.[A-Za-z][A-Za-z0-9]{0,9}$/;
/** A clearly rooted path: Windows drive (`C:\` or `C:/`), UNC (`\\host`) or POSIX (`/name`). */
const ROOTED_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]|\/[^/])/;

/**
 * True for a goal chunk written as a filename, rooted path or snake_case identifier. Lexical syntax only: no
 * filesystem access and no scanner extension allowlist. The chunk ends in a filename suffix, starts with a Windows
 * drive, UNC or POSIX root, contains "_" between alphanumerics, or contains a path separator together with at least
 * one token that is not a function word (so relative prose such as "and/or" or "from/where" stays prose).
 */
function isExplicitPathChunk(chunk: string): boolean {
  const text = chunk.replace(EXPLICIT_CHUNK_LEADING, "").replace(EXPLICIT_CHUNK_TRAILING, "");
  if (!text) return false;
  if (FILENAME_SUFFIX.test(text) || ROOTED_PATH.test(text)) return true;
  if (/[A-Za-z0-9]_[A-Za-z0-9]/.test(text)) return true;
  return /[\\/]/.test(text) && tokenizeGoal(text).some((token) => !CONTEXT_PATH_FUNCTION_WORDS.has(token));
}

/**
 * Terms for scoring repository PATHS against a context goal: likely files, likely tests and docs to check here, and
 * the context pack's intent path boosts and critical-path reservations. Same lowercase split and >2-character rule as
 * before; general-English function words are dropped unless they occur inside an explicit path, filename or snake_case
 * chunk; duplicates are removed in first-occurrence order, so repeating a word adds no path credit. No stemming,
 * synonyms or matching change. A missing goal, or prose made only of function words, yields [] and callers keep their
 * existing empty-term fallback (not an exact-match claim). Heuristic limits: English/ASCII only; hyphenated chunks
 * without a suffix and relative paths made only of function words read as prose, while prose that happens to contain
 * a dotted suffix or to start with "/" reads as a path.
 */
export function extractContextPathTerms(goal?: string): string[] {
  if (!goal?.trim()) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const chunk of goal.split(/\s+/)) {
    const explicit = isExplicitPathChunk(chunk);
    for (const token of tokenizeGoal(chunk)) {
      if (seen.has(token) || (!explicit && CONTEXT_PATH_FUNCTION_WORDS.has(token))) continue;
      seen.add(token);
      terms.push(token);
    }
  }
  return terms;
}

function normalizePath(value: string) {
  return value.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
}

export function classifyGoalTaskIntent(
  goal?: string,
  queryMode: GraphQueryIntentMode = "balanced"
): GoalTaskIntent {
  const text = goal?.trim() ?? "";
  if (!text) {
    if (queryMode === "docs") return "docs";
    if (queryMode === "code") return "general";
    return "general";
  }

  // Explicit setup phrasing wins only when clear.
  if (SETUP_PHRASE.test(text) && !SECURITY_IMPLEMENTATION.test(text)) {
    return "setup";
  }

  // Docs-writing phrase → docs (even if "security architecture" appears after "document the").
  if (DOCS_WRITING_PHRASE.test(text)) {
    return "docs";
  }

  const scores = new Map<GoalTaskIntent, number>();
  for (const [intent, rules] of Object.entries(GOAL_INTENT_WEIGHTS) as Array<
    [Exclude<GoalTaskIntent, "general">, Array<{ re: RegExp; w: number }>]
  >) {
    let score = 0;
    for (const rule of rules) {
      if (rule.re.test(text)) score += rule.w;
    }
    if (score > 0) scores.set(intent, score);
  }

  // Security implementation + code signals beat weak docs (architecture alone).
  const securityScore = scores.get("security") ?? 0;
  const docsScore = scores.get("docs") ?? 0;
  const testsScore = scores.get("tests") ?? 0;
  const backendScore = scores.get("backend") ?? 0;
  if (securityScore >= 3 && !DOCS_WRITING_PHRASE.test(text)) {
    // Implementation-oriented security work (optionally with tests).
    if (testsScore > 0 || backendScore > 0 || /\bimplement|handler|validation|containment\b/i.test(text)) {
      return "security";
    }
    if (securityScore > docsScore) return "security";
  }

  if (scores.size === 0) {
    if (queryMode === "docs") return "docs";
    if (queryMode === "code") return "backend";
    return "general";
  }

  const ranked = [...scores.entries()].sort((left, right) => {
    if (right[1] !== left[1]) return right[1] - left[1];
    // Tie-break: prefer implementation intents over docs/graph when scores equal.
    const order: GoalTaskIntent[] = ["security", "tests", "backend", "frontend", "setup", "graph", "docs"];
    return order.indexOf(left[0]) - order.indexOf(right[0]);
  });

  const top = ranked[0]![0];
  // Never pick docs over security when security score is competitive.
  if (top === "docs" && securityScore >= 3 && securityScore >= docsScore) {
    return "security";
  }
  return top;
}

function pathMatchesGoal(path: string, tokens: string[]): boolean {
  const normalized = normalizePath(path).toLowerCase();
  if (tokens.length === 0) return true;
  return tokens.some((token) => normalized.includes(token));
}

/** Score a path for task relevance (higher is better). Deterministic. */
export function scorePathForGoalIntent(
  path: string,
  intent: GoalTaskIntent,
  tokens: string[]
): number {
  const normalized = normalizePath(path).toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (normalized.includes(token)) score += 3;
  }
  return score + intentPathBoost(path, intent);
}

/**
 * The goal-term-independent part of scorePathForGoalIntent: intent-specific boosts and the stale-plan penalty (pure;
 * scorePathForGoalIntent = 3 per substring token match + this value).
 */
export function intentPathBoost(path: string, intent: GoalTaskIntent): number {
  const normalized = normalizePath(path).toLowerCase();
  let score = 0;
  if (intent === "security" || intent === "backend" || intent === "tests") {
    if (/(?:^|\/|[-_.])(security|capability|capabilities|preload|ipc|symlink|containment|sender)(?:[-_.]|$)/i.test(normalized)
      || /securitypolicy|filecapabilities/i.test(normalized)) {
      score += 12;
    }
    if (/(?:^|\/)main\.(ts|js|cjs|mjs)$/i.test(normalized)) score += 10;
    if (/preload\.(cjs|js|ts|mjs)$/i.test(normalized)) score += 10;
    if (/filecapabilities/i.test(normalized)) score += 10;
    if (/securitypolicy/i.test(normalized)) score += 10;
    if (/\.security\.(test|spec)\./i.test(normalized) || /security\.test\./i.test(normalized)) {
      score += 14;
    }
    if (isTestNodePath(normalized) && /security|capability|ipc|preload/i.test(normalized)) {
      score += 8;
    }
    // Deprioritize sample/demo fixtures that only match weak tokens.
    if (/(?:^|\/)samples?\//i.test(normalized)) score -= 10;
  }
  if (intent === "docs") {
    if (/\.md$/i.test(normalized) || /(?:^|\/)docs\//i.test(normalized)) score += 6;
  }
  // Deprioritize stale plans
  if (/^plan-/i.test(normalized) || /stale/i.test(normalized)) score -= 8;
  return score;
}

function isTestNodePath(path: string) {
  const normalized = normalizePath(path);
  return /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)/i.test(normalized)
    || /\.tests?\./i.test(normalized)
    || /Tests?\./.test(normalized);
}

const TEST_FIXTURE_PATH = /(?:^|\/)tests\/fixtures(?:\/|$)/i;

/** Directory membership alone is not test evidence: tests/ also contains data, helpers and fixture source. */
function hasTestFileName(path: string): boolean {
  const basename = path.split("/").at(-1) ?? "";
  const match = /^(.*)\.([cm]?[jt]s|[jt]sx|cs|py|go|rs|java|kt|rb|php|swift|dart|c|cc|cpp|cxx)$/i.exec(basename);
  if (!match) return false;
  const stem = match[1]!;
  const extension = match[2]!;
  return /(?:^|[._-])(?:tests?|specs?)$/i.test(stem)
    || /^test_/.test(stem)
    || (/^(?:cs|java|kt|swift|php)$/i.test(extension) && /(?:Tests?|Specs?)$/.test(stem));
}

function likelyPathFilters(graph: UnifiedCodeGraph, goal: string | undefined) {
  const recordedTests = new Set<string>();
  const externalPaths = new Set<string>();
  for (const node of graph.nodes) {
    if (node.path && isExternalContextNode(node)) externalPaths.add(normalizePath(node.path));
    if (node.path && (node.kind === "test" || node.metadata?.scannerIsTestFile === true)) {
      recordedTests.add(normalizePath(node.path));
    }
  }
  const mentions = new Set((goal?.match(/`[^`]+`|"[^"]+"|'[^']+'|\S+/g) ?? []).map((chunk) =>
    normalizePath(chunk.replace(EXPLICIT_CHUNK_LEADING, "").replace(EXPLICIT_CHUNK_TRAILING, ""))
      .replace(/\/+$/, "").toLowerCase()
  ));
  const fixturePaths = [...mentions].filter((mention) => TEST_FIXTURE_PATH.test(mention));
  const fixtureAllowed = (path: string) => {
    if (!TEST_FIXTURE_PATH.test(path)) return true;
    const lower = path.toLowerCase();
    return fixturePaths.some((mention) => lower === mention || lower.startsWith(mention + "/"))
      || lower.split("/").slice(0, -1).some((segment) => /^fixture[-_]/.test(segment) && mentions.has(segment));
  };
  const isTest = (path: string) => recordedTests.has(path) || hasTestFileName(path);
  return {
    file: (path: string) => !externalPaths.has(path) && !isTest(path) && fixtureAllowed(path),
    test: (path: string) => !externalPaths.has(path) && isTest(path) && fixtureAllowed(path),
  };
}

/**
 * Context-weighted path scoring (pathScoring "context-weighted"): the candidate path's visible-term specificity score
 * (graphContextTermMatch.ts; the path string only) plus the unchanged intentPathBoost, and the number of goal terms matched.
 */
interface WeightedPathScorer {
  score(path: string): { score: number; matchedTerms: number };
}

function createWeightedPathScorer(index: ContextTermIndex, tokens: string[], intent: GoalTaskIntent): WeightedPathScorer {
  const weights = weighContextTerms(index, tokens);
  return {
    score(path: string) {
      const match = scoreContextPath(path, weights);
      return { score: match.score + intentPathBoost(path, intent), matchedTerms: match.matchedTerms };
    },
  };
}

/**
 * The weighted scorer for likely files: the goal's terms without an incidental prose request for tests, unless the remaining
 * terms give no candidate path positive lexical relevance (path-only, as collectLikelyFiles scores; a term matched only by a
 * symbol label has global df but no path match).
 */
function createLikelyFileScorer(
  index: ContextTermIndex,
  goal: string | undefined,
  tokens: string[],
  intent: GoalTaskIntent,
  candidates: readonly string[]
): WeightedPathScorer {
  const evidenceTerms = withoutIncidentalTestRequest(goal, tokens, (retained) => {
    const weights = weighContextTerms(index, retained);
    return candidates.some((path) => scoreContextPath(path, weights).score > 0);
  });
  return createWeightedPathScorer(index, [...evidenceTerms], intent);
}

/** The normalized, read-first-inclusive candidate paths that collectLikelyFiles ranks (code files, symbols, config files). */
function collectLikelyFileCandidates(graph: UnifiedCodeGraph, readFirstPaths: string[], allow: (path: string) => boolean): string[] {
  const candidates = new Set<string>();
  for (const path of readFirstPaths) candidates.add(normalizePath(path));
  for (const node of graph.nodes) {
    if (!["code_file", "symbol", "config_file"].includes(node.kind)) continue;
    if (node.path) candidates.add(normalizePath(node.path));
  }
  return [...candidates].filter(allow);
}

function collectLikelyFiles(
  candidates: readonly string[],
  tokens: string[],
  readFirstPaths: string[],
  intent: GoalTaskIntent,
  weighted?: WeightedPathScorer
): string[] {
  // Weighted mode: read-first membership is a tie-break after score and matched terms, not added credit; a stable ordinal
  // path order ends every tie.
  const readFirstSet = new Set(readFirstPaths.map(normalizePath));
  const scored: Array<{ path: string; score: number }> = weighted
    ? [...candidates]
      .map((path) => ({ path, ...weighted.score(path), readFirst: readFirstSet.has(path) }))
      .filter((entry) => entry.score > 0 || tokens.length === 0)
      .sort((left, right) =>
        right.score - left.score
        || right.matchedTerms - left.matchedTerms
        || Number(right.readFirst) - Number(left.readFirst)
        || left.path.localeCompare(right.path)
        || compareContextOrdinal(left.path, right.path)
      )
    : [...candidates]
      .map((path) => ({
        path,
        score: scorePathForGoalIntent(path, intent, tokens)
          + (readFirstPaths.some((p) => normalizePath(p) === path) ? 2 : 0),
      }))
      .filter((entry) => entry.score > 0 || tokens.length === 0)
      .sort((left, right) =>
        right.score - left.score || left.path.localeCompare(right.path)
      );
  // For security intent, ensure high-scoring source files are not dropped by weak filters.
  if (intent === "security") {
    const preferred = scored.filter((entry) => entry.score >= 8).map((entry) => entry.path);
    const rest = scored.filter((entry) => entry.score < 8).map((entry) => entry.path);
    return [...new Set([...preferred, ...rest])].slice(0, 12);
  }
  return scored.map((entry) => entry.path).slice(0, 10);
}

function collectLikelyTests(
  graph: UnifiedCodeGraph,
  tokens: string[],
  intent: GoalTaskIntent,
  allow: (path: string) => boolean,
  weighted?: WeightedPathScorer
): string[] {
  const tests = graph.nodes
    .map((node) => node.path)
    .filter((path): path is string => Boolean(path))
    .map(normalizePath)
    .filter(allow);

  const scored: Array<{ path: string; score: number }> = weighted
    ? [...new Set(tests)]
      .map((path) => ({ path, ...weighted.score(path) }))
      .sort((left, right) =>
        right.score - left.score
        || right.matchedTerms - left.matchedTerms
        || left.path.localeCompare(right.path)
        || compareContextOrdinal(left.path, right.path)
      )
    : [...new Set(tests)]
      .map((path) => ({ path, score: scorePathForGoalIntent(path, intent, tokens) }))
      .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));

  if (intent === "security" || intent === "tests" || intent === "backend") {
    // Prefer focused relevant tests even if token overlap is weak.
    const positive = scored.filter((entry) => entry.score > 0);
    if (positive.length > 0) return positive.map((entry) => entry.path).slice(0, 8);
  }
  if (tokens.length === 0) return scored.map((entry) => entry.path).slice(0, 8);
  return scored.filter((entry) => entry.score > 0).map((entry) => entry.path).slice(0, 8);
}

/** Edge metadata value of a recorded file-to-file import (`depends_on` between `code_file` nodes). */
const MODULE_DEPENDENCY_RELATION = "module_dependency";
/** Direct importer tests placed first in likelyTests; dependencies of read-first tests appended to likelyFiles. */
const MAX_PAIRED_TESTS = 3;
const MAX_PAIRED_FILES = 2;

interface ModuleDependencyIndex {
  /** Distinct usable code_file paths (test files included). */
  fileCount: number;
  /** Dependency path -> distinct importing file paths. */
  importers: Map<string, Set<string>>;
  /** Importing file path -> distinct dependency paths. */
  dependencies: Map<string, Set<string>>;
  /** Only extracted imports from the bounded implementation shortlist. */
  supportingFiles: Map<string, Set<string>>;
}

/**
 * Recorded direct imports between code files: `depends_on` edges whose metadata.scannerRelation is exactly
 * "module_dependency", with both endpoints existing code_file nodes that have a usable path. Paths use normalizePath and stay
 * case-sensitive; duplicate nodes, repeated edges and self-imports add nothing, and a node ID seen with two different paths
 * is ignored. One pass over nodes and edges; the graph is not modified.
 */
function buildModuleDependencyIndex(graph: UnifiedCodeGraph, shortlist: Set<string>): ModuleDependencyIndex {
  const pathById = new Map<string, string | null>();
  const files = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind !== "code_file" || typeof node.path !== "string") continue;
    const path = normalizePath(node.path);
    if (!path.trim()) continue;
    files.add(path);
    const known = pathById.get(node.id);
    pathById.set(node.id, known === undefined || known === path ? path : null);
  }
  const importers = new Map<string, Set<string>>();
  const dependencies = new Map<string, Set<string>>();
  const supportingFiles = new Map<string, Set<string>>();
  const link = (map: Map<string, Set<string>>, key: string, value: string) => {
    const set = map.get(key) ?? new Set<string>();
    set.add(value);
    map.set(key, set);
  };
  for (const edge of graph.edges) {
    if (edge.kind !== "depends_on" || edge.metadata?.scannerRelation !== MODULE_DEPENDENCY_RELATION) continue;
    const from = pathById.get(edge.sourceNodeId);
    const to = pathById.get(edge.targetNodeId);
    if (!from || !to || from === to) continue;
    link(dependencies, from, to);
    link(importers, to, from);
    if (edge.provenance === "extracted" && shortlist.has(from)) link(supportingFiles, to, from);
  }
  return { fileCount: files.size, importers, dependencies, supportingFiles };
}

/** Prefer a shared implementation over a generic utility. A majority of all
 * recorded importers must be on-topic, including at least one read-first file.
 * Count paths, not edges, and never use a promoted result to cast another vote. */
function sharedDependency(index: ModuleDependencyIndex, readFirst: Set<string>, allow: (path: string) => boolean) {
  const candidates: Array<{ path: string; fraction: number; votes: number }> = [];
  for (const [path, sources] of index.supportingFiles) {
    if (sources.size < 2 || readFirst.has(path) || !allow(path)) continue;
    if (![...sources].some((source) => readFirst.has(source))) continue;
    const fraction = sources.size / index.importers.get(path)!.size;
    if (fraction > 0.5) candidates.push({ path, fraction, votes: sources.size });
  }
  return candidates.sort((a, b) =>
    b.fraction - a.fraction || b.votes - a.votes || compareContextOrdinal(a.path, b.path)
  )[0]?.path;
}

/**
 * Descending computed strength, then path score, then path. Strengths are compared directly, with no rounding or tolerance;
 * collectReadFirstPairs adds their contributions in a canonical read-first order.
 */
function rankPairCandidates(strength: Map<string, number>, intent: GoalTaskIntent, tokens: string[]): string[] {
  return [...strength.entries()]
    .map(([path, value]) => ({ path, value, score: scorePathForGoalIntent(path, intent, tokens) }))
    .sort((left, right) => right.value - left.value || right.score - left.score || left.path.localeCompare(right.path))
    .map((entry) => entry.path);
}

/**
 * Direct test pairing for read-first files (supplements the path-ranked lists).
 * - Tests: recognized test files that directly import a read-first non-test file, by the sum over linked read-first files of
 *   1 / max(1, distinct importers of that file); at most MAX_PAIRED_TESTS.
 * - Files: non-test files directly imported by a read-first test, excluding hubs (distinct importers >= max(2, ceil(10% of
 *   indexed code files))), by the sum over linking read-first tests of 1 / max(1, distinct importers); at most
 *   MAX_PAIRED_FILES.
 * Read-first paths are never candidates; candidates already in a path-ranked list count toward the limits. Contributions are
 * added over the distinct read-first paths in code-unit order (case-preserving), so a candidate's floating-point sum does not
 * depend on the caller's read-first order.
 */
function collectReadFirstPairs(
  index: ModuleDependencyIndex,
  readFirst: Set<string>,
  intent: GoalTaskIntent,
  tokens: string[],
  filters: ReturnType<typeof likelyPathFilters>
): { tests: string[]; files: string[] } {
  const hubThreshold = Math.max(2, Math.ceil(0.1 * index.fileCount));
  const tests = new Map<string, number>();
  const files = new Map<string, number>();
  for (const path of [...readFirst].sort()) {
    if (filters.test(path)) {
      for (const dependency of index.dependencies.get(path) ?? []) {
        if (readFirst.has(dependency) || !filters.file(dependency)) continue;
        const importerCount = index.importers.get(dependency)?.size ?? 0;
        if (importerCount >= hubThreshold) continue;
        files.set(dependency, (files.get(dependency) ?? 0) + 1 / Math.max(1, importerCount));
      }
      continue;
    }
    if (!filters.file(path)) continue;
    const importers = index.importers.get(path);
    if (!importers) continue;
    const weight = 1 / Math.max(1, importers.size);
    for (const importer of importers) {
      if (readFirst.has(importer) || !filters.test(importer)) continue;
      tests.set(importer, (tests.get(importer) ?? 0) + weight);
    }
  }
  return {
    tests: rankPairCandidates(tests, intent, tokens).slice(0, MAX_PAIRED_TESTS),
    files: rankPairCandidates(files, intent, tokens).slice(0, MAX_PAIRED_FILES),
  };
}

function collectDocsToCheck(
  graph: UnifiedCodeGraph,
  tokens: string[],
  relevantDocPaths: string[],
  intent: GoalTaskIntent
): string[] {
  const docPaths = graph.nodes
    .filter((node) => node.kind === "doc_file" || node.kind === "doc_section")
    .map((node) => node.path ?? node.label)
    .filter((path): path is string => Boolean(path));

  const scored = [...new Set([...relevantDocPaths, ...docPaths].map(normalizePath))]
    .map((path) => {
      let score = scorePathForGoalIntent(path, intent, tokens);
      if (/readme|agents|architecture|contributing|llms|security-overview/i.test(path)) score += 2;
      // Stale plans: keep available but low priority unless docs intent
      if (/^plan-/i.test(path) || /stale/i.test(path)) {
        score = intent === "docs" ? score - 2 : score - 12;
      }
      return { path, score };
    })
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path));

  if (intent === "security" || intent === "backend" || intent === "tests") {
    // Prefer security overview over stale plans
    return scored.filter((entry) => entry.score > -5).map((entry) => entry.path).slice(0, 8);
  }
  return scored.map((entry) => entry.path).slice(0, 8);
}

function inferWorkspaceScope(goal?: string, likelyFiles: string[] = []): string | undefined {
  const haystack = `${goal ?? ""} ${likelyFiles.join(" ")}`.toLowerCase();
  const packageMatch = haystack.match(/packages\/([a-z0-9_-]+)/i)
    ?? likelyFiles.map((file) => file.match(/^packages\/([^/]+)/i)?.[1]).find(Boolean);
  if (packageMatch) {
    const pkg = typeof packageMatch === "string" ? packageMatch : packageMatch[1];
    return `packages/${pkg}`;
  }
  if (/\bbackend\b/.test(haystack)) return "packages/backend";
  if (/\bshared\b/.test(haystack)) return "packages/shared";
  if (/\bcli\b/.test(haystack)) return "packages/cli";
  return undefined;
}

function commandMatchesScope(entry: GraphVerificationCommand, scope?: string) {
  if (!scope) return false;
  const normalizedScope = scope.replace(/\\/g, "/");
  return entry.command.includes(`--workspace=${normalizedScope}`)
    || entry.command.includes(`--workspace ${normalizedScope}`)
    || entry.command.includes(normalizedScope)
    || entry.source.includes(`${normalizedScope}/package.json`);
}

function filterDiscoveredCommands(commands: string[], map: GraphVerificationMap): string[] {
  const discovered = new Set(map.commands.map((entry) => entry.command));
  return [...new Set(commands.filter((command) => discovered.has(command)))];
}

function isUsableCommand(command: GraphVerificationCommand, options: { allowInstall?: boolean } = {}) {
  if (command.risky || command.category === "risky") return false;
  if (command.category === "release" || command.category === "packaging") return false;
  if (command.category === "install" && !options.allowInstall) return false;
  return true;
}

function deriveIntentHint(
  goal: string | undefined,
  explicit?: import("./graphVerificationMap.js").VerificationIntentHint
): import("./graphVerificationMap.js").VerificationIntentHint {
  if (explicit && explicit !== "unspecified") return explicit;
  if (goal && /\b(setup|bootstrap|install\s+deps|onboard|scaffold)\b/i.test(goal)) {
    return "setup";
  }
  return "default";
}

function pickCommands(
  map: GraphVerificationMap,
  categories: VerificationCommandCategory[],
  options: {
    scope?: string;
    limit?: number;
    preferConfidence?: VerificationCommandConfidence[];
    allowInstall?: boolean;
  } = {}
): string[] {
  const limit = options.limit ?? 4;
  const preferConfidence = options.preferConfidence ?? ["script_defined", "ci_observed", "doc_mentioned"];

  const candidates = map.commands.filter((entry) =>
    isUsableCommand(entry, { allowInstall: options.allowInstall })
    && categories.includes(entry.category)
  );

  const ranked = candidates.sort((left, right) => {
    const leftScope = commandMatchesScope(left, options.scope) ? 1 : 0;
    const rightScope = commandMatchesScope(right, options.scope) ? 1 : 0;
    if (leftScope !== rightScope) return rightScope - leftScope;

    const leftConfidence = preferConfidence.indexOf(left.confidence);
    const rightConfidence = preferConfidence.indexOf(right.confidence);
    const leftRank = leftConfidence === -1 ? preferConfidence.length : leftConfidence;
    const rightRank = rightConfidence === -1 ? preferConfidence.length : rightConfidence;
    if (leftRank !== rightRank) return leftRank - rightRank;

    return left.command.localeCompare(right.command);
  });

  return [...new Set(ranked.map((entry) => entry.command))].slice(0, limit);
}

function aggregateConfidence(commands: string[], map: GraphVerificationMap): GraphVerificationPlan["confidence"] {
  if (commands.length === 0) return "low";
  const confidences = commands
    .map((command) => map.commands.find((entry) => entry.command === command)?.confidence)
    .filter((value): value is VerificationCommandConfidence => Boolean(value));

  if (confidences.length === 0) return "low";
  if (confidences.every((value) => value === "inferred")) return "inferred";
  if (new Set(confidences).size > 1) return "mixed";
  return confidences[0];
}

function buildScopedTestCommand(map: GraphVerificationMap, scope?: string): string | undefined {
  const scoped = pickCommands(map, ["unit_test"], { scope, limit: 1 });
  if (scoped[0]) return scoped[0];
  if (scope) return undefined;
  return pickCommands(map, ["unit_test"], { limit: 1 })[0];
}

function hasDiscoveredScopedCommand(map: GraphVerificationMap, scope?: string) {
  if (!scope) return true;
  return map.commands.some((entry) => isUsableCommand(entry) && commandMatchesScope(entry, scope));
}

function buildVerificationPlan(
  map: GraphVerificationMap,
  intent: GoalTaskIntent,
  scope: string | undefined,
  allowInstall: boolean
): GraphVerificationPlan {
  const categories = CATEGORY_BY_INTENT[intent];
  const beforeCategories: VerificationCommandCategory[] = intent === "docs"
    ? ["docs_check", "graph_verification"]
    : intent === "graph"
      ? ["graph_verification", "docs_check"]
      : ["graph_verification"];

  // Setup/bootstrap: surface install in beforeEditing only (never force into after-edit).
  const setupInstall = allowInstall
    ? pickCommands(map, ["install"], { scope, limit: 2, allowInstall: true })
    : [];
  const beforeEditing = filterDiscoveredCommands(
    allowInstall
      ? [...setupInstall, ...pickCommands(map, beforeCategories, { scope, limit: 2, allowInstall: true })].slice(0, 3)
      : pickCommands(map, beforeCategories, { scope, limit: 3, allowInstall }),
    map
  );
  const afterEditing = filterDiscoveredCommands(
    intent === "docs"
      ? pickCommands(map, ["docs_check", "lint"], { scope, limit: 3, allowInstall: false })
      : intent === "graph"
        ? pickCommands(map, ["graph_verification"], { scope, limit: 2, allowInstall: false })
        : [
          buildScopedTestCommand(map, scope),
          ...pickCommands(map, ["build", "typecheck", "lint"], { scope, limit: 2, allowInstall: false }),
        ].filter((command): command is string => Boolean(command)).slice(0, 3),
    map
  );

  let resolvedFallback = filterDiscoveredCommands(
    map.recommendedDefault
      .filter((command) =>
        map.commands.some((entry) =>
          entry.command === command && isUsableCommand(entry, { allowInstall })
        )
      )
      // Prefer install early when setup policy allows it (recommendedDefault order is otherwise build-first).
      .sort((left, right) => {
        if (!allowInstall) return 0;
        const leftInstall = /(?:^|\s)(?:npm ci|npm run install|pnpm install|yarn install)\b/i.test(left) ? 0 : 1;
        const rightInstall = /(?:^|\s)(?:npm ci|npm run install|pnpm install|yarn install)\b/i.test(right) ? 0 : 1;
        return leftInstall - rightInstall;
      })
      .slice(0, 2),
    map
  );
  if (resolvedFallback.length === 0) {
    resolvedFallback = filterDiscoveredCommands(
      pickCommands(map, categories, { scope, limit: 2, allowInstall }),
      map
    );
  }

  const confidence = aggregateConfidence(
    [...beforeEditing, ...afterEditing, ...resolvedFallback],
    map
  );

  return {
    beforeEditing,
    afterEditing,
    fallback: resolvedFallback,
    confidence,
  };
}

function collectRiskNotes(map: GraphVerificationMap, plan: GraphVerificationPlan): string[] {
  const notes: string[] = [];
  for (const conflict of map.conflicts.slice(0, 3)) {
    notes.push(`Conflicting ${conflict.category.replace(/_/g, " ")} commands: ${conflict.commands.slice(0, 3).join(", ")}`);
  }

  const riskyNearSuggested = map.commands
    .filter((entry) => entry.risky || entry.category === "risky")
    .slice(0, 2)
    .map((entry) => `Risky command available but not suggested: ${entry.command}`);
  notes.push(...riskyNearSuggested);

  if (plan.afterEditing.length === 0) {
    notes.push("No focused after-editing verification command matched this goal; use fallback commands.");
  }

  return notes.slice(0, 6);
}

function collectUnsupportedAssumptions(
  map: GraphVerificationMap,
  intent: GoalTaskIntent,
  scope?: string,
  likelyTests: string[] = []
): string[] {
  const assumptions: string[] = [];

  if (scope) {
    assumptions.push(`Scoped verification suggestions to workspace path ${scope} based on goal/file hints.`);
    if (!hasDiscoveredScopedCommand(map, scope)) {
      assumptions.push("A workspace-scoped npm command may be needed, but no discovered command was found.");
    }
  }

  if (intent === "backend" && !map.commands.some((entry) => entry.category === "unit_test" && isUsableCommand(entry))) {
    assumptions.push("No backend unit test command was discovered; after-editing checks may be incomplete.");
  }

  if (intent === "docs" && !map.commands.some((entry) => entry.category === "docs_check" && isUsableCommand(entry))) {
    assumptions.push("No docs-check command was discovered for this repo.");
  }

  if (likelyTests.length === 0 && (intent === "tests" || intent === "backend" || intent === "frontend")) {
    assumptions.push("No graph-indexed test files matched the goal tokens.");
  }

  if (map.commands.some((entry) => entry.confidence === "inferred" && map.gaps.length > 0)) {
    assumptions.push("Some commands are inferred from ecosystem files rather than scripts or CI.");
  }

  return assumptions.slice(0, 6);
}

export function buildTaskVerificationPlan(input: BuildTaskVerificationPlanInput): GraphTaskVerificationSummary {
  // Path-scoring terms: function words and repeated words removed (see extractContextPathTerms).
  const tokens = extractContextPathTerms(input.goal);
  const goalIntent = input.forcedGoalIntent ?? classifyGoalTaskIntent(input.goal, input.queryMode);
  const intentHint = goalIntent === "setup"
    ? "setup"
    : deriveIntentHint(input.goal, input.intentHint);
  const allowInstall = intentHint === "setup";
  const verificationMap = input.verificationMap
    ?? buildVerificationMap(input.graph, input.metadata ?? {}, { intentHint });
  const readFirstPaths = (input.readFirstPaths ?? []).map(normalizePath);
  const relevantDocPaths = (input.relevantDocPaths ?? []).map(normalizePath);

  const termIndex = input.pathScoring === "context-weighted"
    ? input.termIndex ?? buildContextTermIndex(input.graph.nodes)
    : undefined;
  const weighted = termIndex ? createWeightedPathScorer(termIndex, tokens, goalIntent) : undefined;
  // Likely files rank implementation-topic evidence: an incidental prose request for tests is not counted there unless no other
  // goal term matches a candidate path; likely tests keep every term (withoutIncidentalTestRequest).
  const filters = likelyPathFilters(input.graph, input.goal);
  const likelyFileCandidates = collectLikelyFileCandidates(input.graph, readFirstPaths, filters.file);
  const weightedFiles = termIndex
    ? createLikelyFileScorer(termIndex, input.goal, tokens, goalIntent, likelyFileCandidates)
    : undefined;
  const pathRankedFiles = collectLikelyFiles(likelyFileCandidates, tokens, readFirstPaths, goalIntent, weightedFiles);
  const pathRankedTests = collectLikelyTests(input.graph, tokens, goalIntent, filters.test, weighted);
  // Direct test pairing (goal with read-first paths only): selected importer tests go first in likelyTests and selected
  // dependencies of read-first tests after likelyFiles; every path-ranked member is kept. Command scope stays path-ranked.
  let pairs: ReturnType<typeof collectReadFirstPairs> = { tests: [], files: [] };
  let shared: string | undefined;
  if (input.goal?.trim() && readFirstPaths.length > 0) {
    const readFirst = new Set(readFirstPaths);
    const shortlist = new Set(weightedFiles && tokens.length
      ? [...readFirst, ...pathRankedFiles].filter(filters.file) : []);
    const index = buildModuleDependencyIndex(input.graph, shortlist);
    pairs = collectReadFirstPairs(index, readFirst, goalIntent, tokens, filters);
    shared = sharedDependency(index, readFirst, filters.file);
  }
  // Keep the strongest two path matches in place and retain every previous candidate.
  const likelyFiles = [...new Set([
    ...pathRankedFiles.slice(0, 2), ...(shared ? [shared] : []), ...pathRankedFiles.slice(2), ...pairs.files,
  ])];
  const likelyTests = [...new Set([...pairs.tests, ...pathRankedTests])];
  const docsToCheck = collectDocsToCheck(input.graph, tokens, relevantDocPaths, goalIntent);
  const scope = inferWorkspaceScope(input.goal, pathRankedFiles);
  const verificationPlan = buildVerificationPlan(verificationMap, goalIntent, scope, allowInstall);

  const suggestedCommands = filterDiscoveredCommands([
    ...verificationPlan.beforeEditing,
    ...verificationPlan.afterEditing,
    ...verificationPlan.fallback,
  ], verificationMap).slice(0, 8);

  return {
    likelyFiles,
    likelyTests,
    suggestedCommands,
    docsToCheck,
    riskNotes: collectRiskNotes(verificationMap, verificationPlan),
    unsupportedAssumptions: collectUnsupportedAssumptions(verificationMap, goalIntent, scope, likelyTests),
    verificationPlan,
    goalIntent,
  };
}
