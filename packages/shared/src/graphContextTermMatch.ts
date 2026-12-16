import type { UnifiedCodeGraphNode } from "./codeGraph.js";

/**
 * Context-weighted visible-term matching for graph:context goals. It is used only through the explicit "context-weighted"
 * selectors (seedScoring / pathScoring); graph:query, graph:path, rankGraphNodeCandidates, goal-less context and the embedded
 * explorer resolver keep their substring scoring. Pure: no I/O, no global state, inputs are never mutated. Returned
 * representations, token sets, weights and the exported annotation lookup are read-only at runtime (frozen objects without
 * mutators over private storage), so a caller cannot change matching independently of the index's document frequencies.
 *
 * Evidence: a node's label (one known trailing display-kind annotation removed) and its original graph path, which for
 * symbols are the visible symbol name and file. Node IDs, kinds, scanner IDs, project types and metadata values earn no
 * credit, and no source body is read.
 *
 * Matching (frozen rules):
 * - Identifiers are split into alphanumeric runs (ASCII) and each run into components at camelCase, PascalCase, acronym and
 *   letter/digit boundaries (`HTTPServer2Gateway` -> http, server, 2, gateway). Each run is also kept whole
 *   (`AuthController` -> authcontroller), so a whole lowercased identifier and its split words both match.
 * - One plural fold applies to both sides: a word longer than 3 letters ending in "s" but not "ss" drops that "s"
 *   (alerts -> alert, tests -> test; class, access unchanged).
 * - A single-word term matches only an equal whole run or component: no substrings ("pin" never matches "typing").
 * - A multi-word term (the filename phrases of extractContextSeedTerms, such as "io ts") matches a path whose run sequence and
 *   the phrase agree on a common suffix covering the whole shorter one (at least two runs), or a contiguous run sequence of a
 *   non-path label. File extensions take part only in such phrases, never as standalone matches.
 * - Field factor: basename stems and labels are names (factor 2); directory segments are directories (factor 1). A logical
 *   term counts once per node or path, with its best factor, however many representations match it.
 *
 * Specificity: N is the number of distinct original file paths (separators and leading "./" normalized; case and roots
 * kept). A file's evidence is the union of its path and the labels of every node on that path, so many symbols or duplicate
 * projections of one file count once. df(term) is the number of such files matching the term, and
 * weight = round(5 * (1 + ln((N + 1) / (df + 1)))) when df > 0, otherwise 0. The constants are fixed design choices, frozen
 * before evaluation. The weighting does not guarantee that one rare term beats any number of common ones.
 *
 * Limits: English/ASCII tokens, no stemming beyond the plural fold, no synonyms and no semantic negation (an explicitly
 * negated word is still an exact match).
 */

/** How goal terms are matched: the legacy substring scorer (default) or context-weighted visible-term matching. */
export type GraphContextScoring = "substring" | "context-weighted";

/** Fixed scale of the per-file specificity weight. */
export const CONTEXT_TERM_WEIGHT_SCALE = 5;
/** Field factor for basename stems and labels. */
export const CONTEXT_NAME_FACTOR = 2;
/** Field factor for directory segments. */
export const CONTEXT_DIRECTORY_FACTOR = 1;

/**
 * Read-only token membership: a frozen object with no mutators whose storage is private to this module, and whose iteration
 * walks a frozen copy. (A frozen Set would still accept add/delete/clear.)
 */
export interface ContextTokenSet extends Iterable<string> {
  readonly size: number;
  has(token: string): boolean;
}

function freezeTokens(tokens: Iterable<string>): ContextTokenSet {
  const members = new Set(tokens);
  const listed = Object.freeze([...members]);
  return Object.freeze({
    size: listed.length,
    has: (token: string) => members.has(token),
    [Symbol.iterator]: () => listed[Symbol.iterator](),
  });
}

/** The module's own annotation lookup; stripping consults only this, never the exported view. */
const DISPLAY_KIND_ANNOTATIONS: ReadonlySet<string> = new Set([
  "class", "constant", "constructor", "doc_section", "enum", "event", "export", "field", "function", "interface", "method",
  "module", "namespace", "object", "property", "record", "script_entrypoint", "struct", "trait", "type", "variable",
]);

/** Trailing display-kind annotations written by the scanners as "name (kind)"; only these are removed from labels. */
export const CONTEXT_DISPLAY_KIND_ANNOTATIONS: ContextTokenSet = freezeTokens(DISPLAY_KIND_ANNOTATIONS);

/** Node kinds whose label may be a file name (its extension is then not a standalone token). */
const FILE_LIKE_KINDS: ReadonlySet<string> = new Set(["code_file", "config_file", "doc_file", "asset_file", "test"]);
const FILENAME = /^(.*[A-Za-z0-9_])\.([A-Za-z][A-Za-z0-9]{0,9})$/;
const DISPLAY_KIND = /^(.*\S)\s+\(([a-z_]+)\)$/;
const IDENTIFIER_COMPONENT = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;

/** The visible evidence of a node, a path or a file (all tokens lowercased and plural-folded). */
export interface ContextVisibleRepresentation {
  /** Whole runs and components found in name fields (basename stems and labels). */
  readonly name: ContextTokenSet;
  /** Whole runs and components found in directory segments. */
  readonly directory: ContextTokenSet;
  /** Run sequences of full paths, extension included, for filename/path phrases (suffix rule). */
  readonly pathSequences: ReadonlyArray<readonly string[]>;
  /** Run sequences of non-path labels, for phrases (contiguous rule). */
  readonly labelSequences: ReadonlyArray<readonly string[]>;
}

interface RepresentationBuilder {
  name: Set<string>;
  directory: Set<string>;
  pathSequences: string[][];
  labelSequences: string[][];
}

/** A goal term weighed against one index. */
export interface ContextTermWeight {
  /** The folded term (runs joined by single spaces). */
  readonly term: string;
  readonly tokens: readonly string[];
  readonly documentFrequency: number;
  readonly weight: number;
}

/** Result of matching one representation. */
export interface ContextTermMatch {
  readonly score: number;
  /** Distinct logical terms that matched. */
  readonly matchedTerms: number;
}

/**
 * Immutable, transient visible-term index over one graph's nodes (one context call). Not cached across calls.
 * Standalone weighted helpers that receive no index build an equivalent local one over the nodes they were given.
 */
export interface ContextTermIndex {
  /** Distinct original normalized file paths (N). */
  readonly fileCount: number;
  /** Distinct files matching the term (never nodes or symbols). */
  documentFrequency(term: string): number;
  /** The node's visible representation (precomputed for indexed nodes; computed on demand, uncached, for others). */
  representationOf(node: UnifiedCodeGraphNode): ContextVisibleRepresentation;
}

/** One plural fold: drop a trailing "s" from words longer than 3 letters that do not end in "ss". */
export function foldContextTerm(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

/** Components of one identifier run at camelCase, PascalCase, acronym and letter/digit boundaries, lowercased. */
export function splitIdentifierComponents(run: string): string[] {
  return (run.match(IDENTIFIER_COMPONENT) ?? []).map((part) => part.toLowerCase());
}

/** The label without one known trailing display-kind annotation ("roundTotals (function)" -> "roundTotals"). */
export function stripDisplayKindAnnotation(label: string): string {
  const match = DISPLAY_KIND.exec(label);
  const kind = match?.[2];
  return match && kind !== undefined && DISPLAY_KIND_ANNOTATIONS.has(kind) ? (match[1] ?? label) : label;
}

/** File identity for document frequency: separators normalized and leading "./" removed; case and roots kept. */
export function normalizeContextPathIdentity(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

function alphanumericRuns(text: string): string[] {
  return text.split(/[^A-Za-z0-9]+/).filter((run) => run.length > 0);
}

function sequenceOf(text: string): string[] {
  return alphanumericRuns(text).map((run) => foldContextTerm(run.toLowerCase()));
}

function stemOf(basename: string): string {
  return FILENAME.exec(basename)?.[1] ?? basename;
}

function hasUsablePath(node: UnifiedCodeGraphNode): node is UnifiedCodeGraphNode & { path: string } {
  return typeof node.path === "string" && node.path.trim().length > 0;
}

function newBuilder(): RepresentationBuilder {
  return { name: new Set(), directory: new Set(), pathSequences: [], labelSequences: [] };
}

function freezeBuilder(builder: RepresentationBuilder): ContextVisibleRepresentation {
  return Object.freeze({
    name: freezeTokens(builder.name),
    directory: freezeTokens(builder.directory),
    pathSequences: Object.freeze(builder.pathSequences.map((sequence) => Object.freeze([...sequence]))),
    labelSequences: Object.freeze(builder.labelSequences.map((sequence) => Object.freeze([...sequence]))),
  });
}

function addIdentifierForms(target: Set<string>, text: string) {
  for (const run of alphanumericRuns(text)) {
    target.add(foldContextTerm(run.toLowerCase()));
    for (const component of splitIdentifierComponents(run)) target.add(foldContextTerm(component));
  }
}

function addPathForms(target: RepresentationBuilder, path: string) {
  const normalized = normalizeContextPathIdentity(path);
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  const basename = segments.pop();
  for (const segment of segments) addIdentifierForms(target.directory, segment);
  if (basename !== undefined) addIdentifierForms(target.name, stemOf(basename));
  const sequence = sequenceOf(normalized);
  if (sequence.length > 0) target.pathSequences.push(sequence);
}

function basenameOf(path: string): string {
  return normalizeContextPathIdentity(path).split("/").filter((segment) => segment.length > 0).pop() ?? "";
}

function addLabelForms(target: RepresentationBuilder, node: UnifiedCodeGraphNode) {
  const label = stripDisplayKindAnnotation(node.label);
  if (label.trim().length === 0) return;
  if (/[\\/]/.test(label)) {
    addPathForms(target, label);
    return;
  }
  const fileLabel = (hasUsablePath(node) && label === basenameOf(node.path))
    || (FILE_LIKE_KINDS.has(node.kind) && FILENAME.test(label));
  if (fileLabel) {
    addIdentifierForms(target.name, stemOf(label));
    if (!hasUsablePath(node)) {
      const sequence = sequenceOf(label);
      if (sequence.length > 0) target.pathSequences.push(sequence);
    }
    return;
  }
  addIdentifierForms(target.name, label);
  const sequence = sequenceOf(label);
  if (sequence.length > 0) target.labelSequences.push(sequence);
}

function buildNodeRepresentation(node: UnifiedCodeGraphNode): RepresentationBuilder {
  const builder = newBuilder();
  if (hasUsablePath(node)) addPathForms(builder, node.path);
  addLabelForms(builder, node);
  return builder;
}

/** The visible representation of one node: its path and its label, nothing else. */
export function contextNodeRepresentation(node: UnifiedCodeGraphNode): ContextVisibleRepresentation {
  return freezeBuilder(buildNodeRepresentation(node));
}

/** The visible representation of a bare path string (path-ranked likely files and tests). */
export function contextPathRepresentation(path: string): ContextVisibleRepresentation {
  const builder = newBuilder();
  if (path.trim().length > 0) addPathForms(builder, path);
  return freezeBuilder(builder);
}

function suffixAligned(sequence: readonly string[], phrase: readonly string[]): boolean {
  const shared = Math.min(sequence.length, phrase.length);
  if (shared < 2) return false;
  for (let offset = 1; offset <= shared; offset += 1) {
    if (sequence[sequence.length - offset] !== phrase[phrase.length - offset]) return false;
  }
  return true;
}

function containsContiguous(sequence: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length < 2 || phrase.length > sequence.length) return false;
  for (let start = 0; start + phrase.length <= sequence.length; start += 1) {
    let equal = true;
    for (let index = 0; index < phrase.length && equal; index += 1) equal = sequence[start + index] === phrase[index];
    if (equal) return true;
  }
  return false;
}

function phraseMatches(representation: ContextVisibleRepresentation, phrase: readonly string[]): boolean {
  return representation.pathSequences.some((sequence) => suffixAligned(sequence, phrase))
    || representation.labelSequences.some((sequence) => containsContiguous(sequence, phrase));
}

/** Folded term tokens; empty when the term has no alphanumeric run. */
function termTokens(term: string): string[] {
  return alphanumericRuns(term).map((run) => foldContextTerm(run.toLowerCase()));
}

/** The best field factor of one logical term in a representation (0 when it does not match). */
function termFactor(representation: ContextVisibleRepresentation, tokens: readonly string[]): number {
  if (tokens.length > 1) return phraseMatches(representation, tokens) ? CONTEXT_NAME_FACTOR : 0;
  const token = tokens[0];
  if (token === undefined) return 0;
  if (representation.name.has(token)) return CONTEXT_NAME_FACTOR;
  return representation.directory.has(token) ? CONTEXT_DIRECTORY_FACTOR : 0;
}

/** The fixed specificity weight for a term found in `documentFrequency` of `fileCount` files. */
export function contextTermWeight(documentFrequency: number, fileCount: number): number {
  if (!(documentFrequency > 0) || !(fileCount > 0)) return 0;
  return Math.round(CONTEXT_TERM_WEIGHT_SCALE * (1 + Math.log((fileCount + 1) / (documentFrequency + 1))));
}

/** Older exports store source-less dependency titles as symbol paths. Use scanner
 * identity, not display text: a real local filename can also contain "(external)". */
export function isExternalContextNode(node: UnifiedCodeGraphNode): boolean {
  if (node.kind === "external_dep") return true;
  if (node.kind !== "symbol") return false;
  const { scannerRelation, productNodeId } = node.metadata ?? {};
  return scannerRelation === "external_import" || scannerRelation === "external_using"
    || (typeof productNodeId === "string" && productNodeId.startsWith("code-scan:external:"));
}

/** Builds the transient index over the given nodes (typically the context builder's whole graph). */
export function buildContextTermIndex(nodes: readonly UnifiedCodeGraphNode[]): ContextTermIndex {
  const representations = new Map<UnifiedCodeGraphNode, ContextVisibleRepresentation>();
  const files = new Map<string, RepresentationBuilder>();
  for (const node of nodes) {
    const builder = buildNodeRepresentation(node);
    representations.set(node, freezeBuilder(builder));
    if (!hasUsablePath(node)) continue;
    const identity = normalizeContextPathIdentity(node.path);
    const union = files.get(identity) ?? newBuilder();
    for (const token of builder.name) union.name.add(token);
    for (const token of builder.directory) union.directory.add(token);
    union.pathSequences.push(...builder.pathSequences);
    union.labelSequences.push(...builder.labelSequences);
    files.set(identity, union);
  }
  const fileRepresentations = [...files.values()].map(freezeBuilder);
  const tokenFiles = new Map<string, number>();
  for (const file of fileRepresentations) {
    for (const token of new Set([...file.name, ...file.directory])) tokenFiles.set(token, (tokenFiles.get(token) ?? 0) + 1);
  }
  const fileCount = fileRepresentations.length;
  return Object.freeze({
    fileCount,
    documentFrequency(term: string): number {
      const tokens = termTokens(term);
      if (tokens.length === 0) return 0;
      if (tokens.length === 1) return tokenFiles.get(tokens[0]!) ?? 0;
      return fileRepresentations.filter((file) => phraseMatches(file, tokens)).length;
    },
    representationOf(node: UnifiedCodeGraphNode): ContextVisibleRepresentation {
      return representations.get(node) ?? contextNodeRepresentation(node);
    },
  });
}

/**
 * Weighs goal terms against an index, once per call. Terms are folded and de-duplicated (first occurrence kept), so "tests"
 * and "test" are one logical term; terms without an alphanumeric run are dropped.
 */
export function weighContextTerms(index: ContextTermIndex, terms: readonly string[]): readonly ContextTermWeight[] {
  const seen = new Set<string>();
  const weights: ContextTermWeight[] = [];
  for (const term of terms) {
    const tokens = termTokens(term);
    if (tokens.length === 0) continue;
    const key = tokens.join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    const documentFrequency = index.documentFrequency(key);
    weights.push(Object.freeze({
      term: key, tokens: Object.freeze(tokens), documentFrequency, weight: contextTermWeight(documentFrequency, index.fileCount),
    }));
  }
  return Object.freeze(weights);
}

/** Sum of weight x best field factor over the distinct terms that match the representation. */
export function scoreContextRepresentation(
  representation: ContextVisibleRepresentation,
  weights: readonly ContextTermWeight[]
): ContextTermMatch {
  let score = 0;
  let matchedTerms = 0;
  for (const term of weights) {
    if (term.weight <= 0) continue;
    const factor = termFactor(representation, term.tokens);
    if (factor === 0) continue;
    score += term.weight * factor;
    matchedTerms += 1;
  }
  return { score, matchedTerms };
}

/** Weighted match of one node (its label and path) through the index. */
export function scoreContextNode(
  index: ContextTermIndex,
  node: UnifiedCodeGraphNode,
  weights: readonly ContextTermWeight[]
): ContextTermMatch {
  return scoreContextRepresentation(index.representationOf(node), weights);
}

/** Weighted match of a bare path string (the candidate path only). */
export function scoreContextPath(path: string, weights: readonly ContextTermWeight[]): ContextTermMatch {
  return scoreContextRepresentation(contextPathRepresentation(path), weights);
}

function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Final stable tie-break for the weighted mode: normalized path, then node ID, in UTF-16 code-unit order. */
export function compareContextNodeIdentity(left: UnifiedCodeGraphNode, right: UnifiedCodeGraphNode): number {
  const leftPath = hasUsablePath(left) ? normalizeContextPathIdentity(left.path) : "";
  const rightPath = hasUsablePath(right) ? normalizeContextPathIdentity(right.path) : "";
  return compareOrdinal(leftPath, rightPath) || compareOrdinal(left.id, right.id);
}

/** Ordinal string order (UTF-16 code units), for final tie-breaks on paths. */
export function compareContextOrdinal(left: string, right: string): number {
  return compareOrdinal(left, right);
}
