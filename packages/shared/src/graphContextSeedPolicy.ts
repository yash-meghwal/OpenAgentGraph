import { extractContextPathTerms } from "./graphVerificationPlan.js";

/** Same edge trimming as the context path-term rule. */
const EDGE_LEADING = /^[`'"([{<]+/;
const EDGE_TRAILING = /[`'"\])}>,;:!?.]+$/;
/** Same filename-suffix syntax as the context path-term rule: a name character, "." and a 1-10 character suffix. */
const FILENAME_SUFFIX = /[A-Za-z0-9_]\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const SENTENCE_TRAILING = /[,;:!?.]+$/;

function lexicalTokens(text: string) {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** A chunk written as code: wrapped in backticks or in matching quotes (trailing sentence punctuation ignored). */
function codeMarkedText(chunk: string): string | undefined {
  const text = chunk.replace(SENTENCE_TRAILING, "");
  const open = text[0];
  if (text.length < 3 || !open || !"`'\"".includes(open) || text[text.length - 1] !== open) return undefined;
  return text.slice(1, -1);
}

/**
 * Lexical seed terms for a context goal (graph:context only; graph:query and graph:path keep the default tokenizer).
 * Deterministic, lowercase and deduplicated in first-occurrence order, so a repeated word adds no seed credit. For each
 * whitespace chunk of the sanitized goal:
 * 1. the accepted context path-term rule (extractContextPathTerms): alphanumeric tokens longer than two characters, with
 *    general-English function words dropped unless the chunk is a filename, rooted path, snake_case or separator path;
 * 2. a filename chunk adds its whole normalized text as one phrase term (`io.ts` -> "io ts", `src/io.ts` -> "src io ts")
 *    when the phrase has at least two tokens and four characters, and its final extension token is not a standalone term
 *    (an extension alone matches every file of that type);
 * 3. a code-marked chunk (backticks or matching quotes) adds all its tokens of two or more characters, function words
 *    included, so an explicit `id` survives.
 * No other two-character word is a term (me, to, is, ui, id in prose). Function-word-only, missing or blank goals give [],
 * which callers treat as "no lexical evidence". No stemming, synonyms, corpus exceptions or filesystem access. Limits:
 * English/ASCII; terms are matched as substrings by the existing scorer, so a short or phrase term can still occur inside a
 * longer name (`id` in "provider", "io ts" in "audio.ts"), and directory tokens of an explicit path ("src") match broadly.
 */
export function extractContextSeedTerms(goal?: string): string[] {
  if (!goal?.trim()) return [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (term: string) => {
    if (seen.has(term)) return;
    seen.add(term);
    terms.push(term);
  };
  for (const chunk of goal.split(/\s+/)) {
    if (!chunk) continue;
    const code = codeMarkedText(chunk);
    let chunkTerms = code !== undefined
      ? lexicalTokens(code).filter((token) => token.length >= 2)
      : extractContextPathTerms(chunk);
    const trimmed = (code ?? chunk).replace(EDGE_LEADING, "").replace(EDGE_TRAILING, "");
    if (FILENAME_SUFFIX.test(trimmed)) {
      const tokens = lexicalTokens(trimmed);
      const extension = tokens[tokens.length - 1];
      chunkTerms = chunkTerms.filter((term) => term !== extension);
      const phrase = tokens.join(" ");
      if (tokens.length >= 2 && phrase.length >= 4) chunkTerms.push(phrase);
    }
    for (const term of chunkTerms) add(term);
  }
  return terms;
}
