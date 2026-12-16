/**
 * Explicit scan policy for deterministic code-intelligence scans (Slice 3B).
 * Single evaluation owner for CLI + backend — no duplicate policy engines.
 */
import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";
import type { SkipReason } from "@openagentgraph/shared";

export const SCAN_POLICY_SCHEMA_VERSION = "1.0" as const;
export const SCAN_POLICY_DIAGNOSTICS_VERSION = "1.0" as const;
export const SCAN_POLICY_DIAGNOSTIC_SAMPLE_LIMIT = 32;
export const SCAN_POLICY_DIAGNOSTIC_SAMPLE_HARD_MAX = 64;

export type ScanIgnoreSourceId = "gitignore" | "oagignore" | "dockerignore";

export const ALL_SCAN_IGNORE_SOURCES: readonly ScanIgnoreSourceId[] = [
  "gitignore",
  "oagignore",
  "dockerignore",
] as const;

export const DEFAULT_SCAN_IGNORE_SOURCES: readonly ScanIgnoreSourceId[] = [
  "gitignore",
  "oagignore",
] as const;

export type ScanPathPatternOrigin =
  | "cli_include"
  | "cli_exclude"
  | "api_include"
  | "api_exclude";

export type ScanPathPattern = {
  pattern: string;
  raw: string;
  origin: ScanPathPatternOrigin;
};

export type ScanRequestedCoverageKind = "tests" | "docs" | "security_source" | "path";

export type ScanRequestedCoverage = {
  paths?: string[];
  kinds?: ScanRequestedCoverageKind[];
};

export type ScanPolicy = {
  schemaVersion: typeof SCAN_POLICY_SCHEMA_VERSION;
  ignoreSources: ScanIgnoreSourceId[];
  excludes: ScanPathPattern[];
  includes: ScanPathPattern[];
  includeNestedRepositories: boolean;
  requestedCoverage?: ScanRequestedCoverage;
};

export type ScanDecisionSource =
  | "containment"
  | "symlink_containment"
  | "git_metadata"
  | "explicit_exclude"
  | "explicit_include"
  | "ignore_source"
  | "global_default"
  | "nested_repo_policy"
  | "breaker"
  | "unsupported"
  | "too_large"
  | "unreadable"
  | "admit";

export type ScanPathDecision = {
  path: string;
  isDirectory: boolean;
  action: "scan" | "skip" | "enter";
  source: ScanDecisionSource;
  reasonCode: SkipReason | "included" | "entered" | "admit";
  detail: string;
  pattern?: string;
  patternOrigin?: string;
  overridden?: {
    wouldHaveSkippedBy: ScanDecisionSource;
    pattern?: string;
  };
};

export type ScanPolicyDiagnosticSample = {
  path: string;
  action: "scan" | "skip" | "enter";
  source: ScanDecisionSource;
  detail: string;
  pattern?: string;
  patternOrigin?: string;
  overridden?: ScanPathDecision["overridden"];
};

export type ScanCoverageDiagnostic = {
  kind: ScanRequestedCoverageKind | "path";
  path?: string;
  status: "present" | "excluded" | "missing" | "truncated";
  reasonCode: string;
  detail: string;
  hardWarning: boolean;
};

export type ScanPolicyDiagnostics = {
  schemaVersion: typeof SCAN_POLICY_DIAGNOSTICS_VERSION;
  policy: ScanPolicy;
  policyFingerprint: string;
  ignoreSourceFiles: Array<{
    source: ScanIgnoreSourceId;
    path: string;
    present: boolean;
    ruleCount: number;
  }>;
  skippedCountsByReason: Partial<Record<string, number>>;
  samples: ScanPolicyDiagnosticSample[];
  nestedRepositories: {
    encountered: string[];
    included: string[];
    skipped: Array<{ path: string; reason: string; detail: string }>;
  };
  gitMetadataSkips: number;
  containmentRejections: number;
  breaker: {
    partial: boolean;
    hits: Array<{ key: string; detail: string }>;
  };
  coverage: ScanCoverageDiagnostic[];
};

export function createDefaultScanPolicy(overrides?: Partial<ScanPolicy>): ScanPolicy {
  return {
    schemaVersion: SCAN_POLICY_SCHEMA_VERSION,
    ignoreSources: overrides?.ignoreSources
      ? normalizeIgnoreSources(overrides.ignoreSources)
      : [...DEFAULT_SCAN_IGNORE_SOURCES],
    excludes: overrides?.excludes ? [...overrides.excludes] : [],
    includes: overrides?.includes ? [...overrides.includes] : [],
    includeNestedRepositories: overrides?.includeNestedRepositories ?? false,
    requestedCoverage: overrides?.requestedCoverage,
  };
}

export function isGitMetadataName(name: string): boolean {
  return name.toLowerCase() === ".git";
}

export function hasGitMetadataSegment(posixPath: string): boolean {
  return posixPath.split("/").filter(Boolean).some(isGitMetadataName);
}

export function toPosixRelative(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "") || ".";
}

function escapeRegex(value: string) {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** CLI include/exclude glob → RegExp over POSIX relative paths. */
export function compileCliGlob(pattern: string): RegExp {
  let p = pattern.trim();
  if (p.endsWith("/")) p = p.slice(0, -1);
  const parts = p.split("/");
  const regexParts = parts.map((segment) => {
    if (segment === "**") return ".*";
    return segment
      .split("*")
      .map((chunk) => chunk.split("?").map(escapeRegex).join("[^/]"))
      .join("[^/]*");
  });
  // Join with / but ** already is .*
  let body = "";
  for (let i = 0; i < regexParts.length; i += 1) {
    if (regexParts[i] === ".*") {
      body += i === 0 ? ".*" : "(?:/.*)?";
    } else {
      body += (i === 0 || regexParts[i - 1] === ".*" ? "" : "/") + regexParts[i];
      if (regexParts[i - 1] === ".*" && i > 0) {
        // already handled
      }
    }
  }
  // Simpler rebuild:
  body = parts
    .map((segment) => {
      if (segment === "**") return "§DOUBLE§";
      return segment
        .split("*")
        .map((chunk) => chunk.split("?").map(escapeRegex).join("[^/]"))
        .join("[^/]*");
    })
    .join("/")
    .replace(/§DOUBLE§/g, ".*")
    .replace(/\/\.\*\//g, "/(?:.*/)?")
    .replace(/^\.\*\//, "(?:.*/)?")
    .replace(/\/\.\*$/, "(?:/.*)?");

  // Match path or any descendant when pattern was directory-ish
  return new RegExp(`^(?:${body})(?:$|/)`);
}

export function matchCliPattern(pattern: string, posixPath: string): boolean {
  const normalizedPath = toPosixRelative(posixPath);
  const normalizedPattern = toPosixRelative(pattern.replace(/\/$/, ""));
  // Unanchored name match: "foo" → any segment
  if (!normalizedPattern.includes("/") && !normalizedPattern.includes("*") && !normalizedPattern.includes("?")) {
    const segments = normalizedPath.split("/");
    return segments.includes(normalizedPattern);
  }
  // Leading **/ if pattern has no path and has wildcards only on basename
  try {
    const re = compileCliGlob(normalizedPattern);
    if (re.test(normalizedPath)) return true;
    // Also try **/prefix for unanchored multi-segment without **
    if (!normalizedPattern.startsWith("**")) {
      const re2 = compileCliGlob(`**/${normalizedPattern}`);
      if (re2.test(normalizedPath)) return true;
    }
    return false;
  } catch {
    return normalizedPath === normalizedPattern || normalizedPath.startsWith(`${normalizedPattern}/`);
  }
}

export function findMatchingPattern(
  patterns: ScanPathPattern[],
  posixPath: string
): ScanPathPattern | undefined {
  for (const entry of patterns) {
    if (matchCliPattern(entry.pattern, posixPath)) return entry;
  }
  return undefined;
}

export function normalizeIgnoreSources(sources: readonly string[]): ScanIgnoreSourceId[] {
  const allowed = new Set<string>(ALL_SCAN_IGNORE_SOURCES);
  const out: ScanIgnoreSourceId[] = [];
  const seen = new Set<string>();
  for (const raw of sources) {
    const id = raw.trim().toLowerCase();
    if (!id) continue;
    if (!allowed.has(id)) {
      throw new Error(
        `Invalid --ignore-sources value '${raw}'. Allowed: gitignore, oagignore, dockerignore.`
      );
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id as ScanIgnoreSourceId);
    }
  }
  return out;
}

export function normalizeCliPathPattern(
  raw: string,
  origin: ScanPathPatternOrigin
): ScanPathPattern {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Invalid --include/--exclude: empty pattern.");
  }
  if (trimmed.startsWith("!")) {
    throw new Error(
      "Invalid --include/--exclude: '!' negation is not supported; use --exclude instead."
    );
  }
  let pattern = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  if (pattern.startsWith("/") || /^[a-zA-Z]:/.test(pattern) || pattern.startsWith("//")) {
    throw new Error(`Invalid --include/--exclude: absolute paths are not allowed: ${raw}`);
  }
  // Reject escaping .. segments
  const segments = pattern.split("/");
  let depth = 0;
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`Invalid --include/--exclude: pattern escapes workspace: ${raw}`);
      }
    } else {
      depth += 1;
    }
  }
  pattern = pattern.replace(/\/+/g, "/");
  if (pattern.endsWith("/") && pattern.length > 1) {
    // keep trailing slash meaning as directory — strip for storage, match handles descendants
    pattern = pattern.replace(/\/+$/, "");
  }
  return { pattern, raw: trimmed, origin };
}

export function dedupePatterns(patterns: ScanPathPattern[]): ScanPathPattern[] {
  const seen = new Set<string>();
  const out: ScanPathPattern[] = [];
  for (const p of patterns) {
    const key = `${p.origin}:${p.pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

export function fingerprintScanPolicy(policy: ScanPolicy): string {
  const payload = {
    schemaVersion: policy.schemaVersion,
    ignoreSources: [...policy.ignoreSources].sort(),
    includes: policy.includes.map((p) => ({ pattern: p.pattern, origin: p.origin })),
    excludes: policy.excludes.map((p) => ({ pattern: p.pattern, origin: p.origin })),
    includeNestedRepositories: policy.includeNestedRepositories,
    requestedCoverage: policy.requestedCoverage
      ? {
          paths: [...(policy.requestedCoverage.paths ?? [])].sort(),
          kinds: [...(policy.requestedCoverage.kinds ?? [])].sort(),
        }
      : null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Parse shared scan-policy flags from argv; returns remaining argv.
 */
export function parseScanPolicyFromArgv(argv: string[]): {
  policy: ScanPolicy;
  restArgv: string[];
  errors: string[];
} {
  const errors: string[] = [];
  let ignoreSources: ScanIgnoreSourceId[] | undefined;
  const includes: ScanPathPattern[] = [];
  const excludes: ScanPathPattern[] = [];
  let includeNestedRepositories = false;
  const restArgv: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    try {
      if (arg === "--ignore-sources") {
        const value = argv[index + 1];
        if (!value || value.startsWith("--")) {
          errors.push("--ignore-sources requires a comma-separated list.");
          continue;
        }
        ignoreSources = normalizeIgnoreSources(value.split(","));
        index += 1;
      } else if (arg === "--include") {
        const value = argv[index + 1];
        if (!value || value.startsWith("--")) {
          errors.push("--include requires a pattern.");
          continue;
        }
        includes.push(normalizeCliPathPattern(value, "cli_include"));
        index += 1;
      } else if (arg === "--exclude") {
        const value = argv[index + 1];
        if (!value || value.startsWith("--")) {
          errors.push("--exclude requires a pattern.");
          continue;
        }
        excludes.push(normalizeCliPathPattern(value, "cli_exclude"));
        index += 1;
      } else if (arg === "--include-nested-repositories") {
        includeNestedRepositories = true;
      } else {
        restArgv.push(arg);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      // skip value token if present
      if (
        (arg === "--ignore-sources" || arg === "--include" || arg === "--exclude")
        && argv[index + 1]
        && !argv[index + 1].startsWith("--")
      ) {
        index += 1;
      }
    }
  }

  const policy = createDefaultScanPolicy({
    ignoreSources: ignoreSources ?? [...DEFAULT_SCAN_IGNORE_SOURCES],
    includes: dedupePatterns(includes),
    excludes: dedupePatterns(excludes),
    includeNestedRepositories,
  });

  return { policy, restArgv, errors };
}

export function assertValidScanPolicy(policy: ScanPolicy): void {
  normalizeIgnoreSources(policy.ignoreSources);
  for (const p of policy.includes) {
    normalizeCliPathPattern(p.raw || p.pattern, p.origin);
  }
  for (const p of policy.excludes) {
    normalizeCliPathPattern(p.raw || p.pattern, p.origin);
  }
}

/**
 * Validate untrusted API/JSON input into a ScanPolicy.
 * Rejects unknown fields that would change semantics silently? (extra fields ignored).
 */
export function parseScanPolicyFromUnknown(value: unknown): ScanPolicy {
  if (value === undefined || value === null) {
    return createDefaultScanPolicy();
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid scanPolicy: expected an object.");
  }
  const raw = value as Record<string, unknown>;
  const ignoreSources = raw.ignoreSources === undefined
    ? [...DEFAULT_SCAN_IGNORE_SOURCES]
    : normalizeIgnoreSources(
      Array.isArray(raw.ignoreSources)
        ? raw.ignoreSources.map((entry) => String(entry))
        : String(raw.ignoreSources).split(",")
    );
  const mapPatterns = (entries: unknown, origin: ScanPathPatternOrigin): ScanPathPattern[] => {
    if (entries === undefined) return [];
    if (!Array.isArray(entries)) {
      throw new Error(`Invalid scanPolicy: ${origin} must be an array.`);
    }
    return dedupePatterns(
      entries.map((entry) => {
        if (typeof entry === "string") {
          return normalizeCliPathPattern(entry, origin);
        }
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const obj = entry as Record<string, unknown>;
          const pattern = String(obj.pattern ?? obj.raw ?? "");
          return normalizeCliPathPattern(pattern, origin);
        }
        throw new Error(`Invalid scanPolicy pattern entry for ${origin}.`);
      })
    );
  };
  const includes = mapPatterns(raw.includes, "api_include");
  const excludes = mapPatterns(raw.excludes, "api_exclude");
  const includeNestedRepositories = Boolean(raw.includeNestedRepositories);
  let requestedCoverage: ScanRequestedCoverage | undefined;
  if (raw.requestedCoverage && typeof raw.requestedCoverage === "object" && !Array.isArray(raw.requestedCoverage)) {
    const rc = raw.requestedCoverage as Record<string, unknown>;
    requestedCoverage = {
      paths: Array.isArray(rc.paths) ? rc.paths.map((p) => String(p)) : undefined,
      kinds: Array.isArray(rc.kinds)
        ? rc.kinds.map((k) => String(k) as ScanRequestedCoverageKind)
        : undefined,
    };
  }
  const policy = createDefaultScanPolicy({
    ignoreSources,
    includes,
    excludes,
    includeNestedRepositories,
    requestedCoverage,
  });
  assertValidScanPolicy(policy);
  return policy;
}

export function createEmptyScanPolicyDiagnostics(policy: ScanPolicy): ScanPolicyDiagnostics {
  return {
    schemaVersion: SCAN_POLICY_DIAGNOSTICS_VERSION,
    policy,
    policyFingerprint: fingerprintScanPolicy(policy),
    ignoreSourceFiles: [],
    skippedCountsByReason: {},
    samples: [],
    nestedRepositories: { encountered: [], included: [], skipped: [] },
    gitMetadataSkips: 0,
    containmentRejections: 0,
    breaker: { partial: false, hits: [] },
    coverage: [],
  };
}

export function pushDiagnosticSample(
  diagnostics: ScanPolicyDiagnostics,
  sample: ScanPolicyDiagnosticSample,
  limit = SCAN_POLICY_DIAGNOSTIC_SAMPLE_LIMIT
) {
  const hardMax = Math.min(limit, SCAN_POLICY_DIAGNOSTIC_SAMPLE_HARD_MAX);
  if (diagnostics.samples.length >= hardMax) return;
  diagnostics.samples.push({
    ...sample,
    detail: sample.detail.slice(0, 240),
  });
}

export function finalizeScanPolicyDiagnostics(diagnostics: ScanPolicyDiagnostics): ScanPolicyDiagnostics {
  diagnostics.samples.sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    const sourceCmp = a.source.localeCompare(b.source);
    if (sourceCmp !== 0) return sourceCmp;
    const patCmp = (a.pattern ?? "").localeCompare(b.pattern ?? "");
    if (patCmp !== 0) return patCmp;
    return a.action.localeCompare(b.action);
  });
  if (diagnostics.samples.length > SCAN_POLICY_DIAGNOSTIC_SAMPLE_LIMIT) {
    diagnostics.samples = diagnostics.samples.slice(0, SCAN_POLICY_DIAGNOSTIC_SAMPLE_LIMIT);
  }
  diagnostics.nestedRepositories.encountered = [...new Set(diagnostics.nestedRepositories.encountered)].sort().slice(0, 32);
  diagnostics.nestedRepositories.included = [...new Set(diagnostics.nestedRepositories.included)].sort().slice(0, 32);
  diagnostics.nestedRepositories.skipped = diagnostics.nestedRepositories.skipped
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, 32);
  diagnostics.coverage = diagnostics.coverage
    .slice()
    .sort((a, b) => (a.path ?? a.kind).localeCompare(b.path ?? b.kind))
    .slice(0, 32);
  return diagnostics;
}

/** Safe nested-repo marker check: immediate children only, no .git content read. */
export async function isNestedRepositoryRoot(absoluteDirectory: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(absoluteDirectory, { withFileTypes: true });
    return entries.some((entry) => isGitMetadataName(entry.name));
  } catch {
    return false;
  }
}

/**
 * Shared path-policy evaluator (steps 2–6). Callers perform step 1 containment
 * and step 7 breakers. Used by codeScanner and Project Graph walker — no dual logic.
 */
export function evaluateScanPolicyPath(input: {
  posixPath: string;
  isDirectory: boolean;
  policy: ScanPolicy;
  ignoreFileSkip: { reason: SkipReason; detail: string; pattern?: string } | null;
  globalSkip: { reason: SkipReason; detail: string; pattern?: string } | null;
  isNestedRepositoryRoot: boolean;
}): {
  action: "admit" | "skip";
  reason?: SkipReason;
  source: ScanDecisionSource;
  detail: string;
  pattern?: string;
  patternOrigin?: string;
  overridden?: ScanPathDecision["overridden"];
  includeMatch?: ScanPathPattern;
} {
  const posixPath = toPosixRelative(input.posixPath);

  // Step 2: .git metadata
  if (hasGitMetadataSegment(posixPath)) {
    return {
      action: "skip",
      reason: "git_metadata",
      source: "git_metadata",
      detail: "Skipped because path is or is under a .git metadata entry.",
      pattern: ".git",
      patternOrigin: "git_metadata",
    };
  }

  // Step 3: explicit excludes
  const excludeMatch = findMatchingPattern(input.policy.excludes, posixPath);
  if (excludeMatch) {
    return {
      action: "skip",
      reason: "explicit_exclude",
      source: "explicit_exclude",
      detail: `Skipped by explicit exclude '${excludeMatch.pattern}' (${excludeMatch.origin}).`,
      pattern: excludeMatch.pattern,
      patternOrigin: excludeMatch.origin,
    };
  }

  // Step 4: includes (may override 5–6)
  const includeMatch = findMatchingPattern(input.policy.includes, posixPath);

  // Step 5: ignore sources
  if (!includeMatch && input.ignoreFileSkip) {
    return {
      action: "skip",
      reason: input.ignoreFileSkip.reason,
      source: "ignore_source",
      detail: input.ignoreFileSkip.detail,
      pattern: input.ignoreFileSkip.pattern,
      patternOrigin: input.ignoreFileSkip.reason,
    };
  }

  // Step 6a: global defaults
  if (!includeMatch && input.globalSkip) {
    return {
      action: "skip",
      reason: "global",
      source: "global_default",
      detail: input.globalSkip.detail,
      pattern: input.globalSkip.pattern,
      patternOrigin: "global",
    };
  }

  // Step 6b: nested-repo barrier (directories)
  if (
    input.isDirectory
    && !includeMatch
    && !input.policy.includeNestedRepositories
    && input.isNestedRepositoryRoot
  ) {
    return {
      action: "skip",
      reason: "nested_repo_blocked",
      source: "nested_repo_policy",
      detail: "Nested repository root blocked by default scan policy. Explicit --include may admit source; .git metadata is never scanned.",
      patternOrigin: "nested_repo_policy",
    };
  }

  let overridden: ScanPathDecision["overridden"] | undefined;
  if (includeMatch) {
    if (input.ignoreFileSkip) {
      overridden = { wouldHaveSkippedBy: "ignore_source", pattern: input.ignoreFileSkip.pattern };
    } else if (input.globalSkip) {
      overridden = { wouldHaveSkippedBy: "global_default", pattern: input.globalSkip.pattern };
    } else if (
      input.isDirectory
      && !input.policy.includeNestedRepositories
      && input.isNestedRepositoryRoot
    ) {
      overridden = { wouldHaveSkippedBy: "nested_repo_policy" };
    }
  }

  return {
    action: "admit",
    source: includeMatch ? "explicit_include" : "admit",
    detail: includeMatch
      ? `Admitted by explicit include '${includeMatch.pattern}' (${includeMatch.origin}).`
      : "Path admitted by scan policy.",
    pattern: includeMatch?.pattern,
    patternOrigin: includeMatch?.origin,
    overridden,
    includeMatch,
  };
}

export function evaluateRequestedCoverage(input: {
  policy: ScanPolicy;
  indexedPaths: Set<string>;
  skipByPath: Map<string, { reason: string; detail: string }>;
  partial?: boolean;
}): ScanCoverageDiagnostic[] {
  const requested = input.policy.requestedCoverage;
  if (!requested) return [];
  const out: ScanCoverageDiagnostic[] = [];

  const considerPath = (rel: string, kind: ScanCoverageDiagnostic["kind"]) => {
    const posix = toPosixRelative(rel);
    if (input.indexedPaths.has(posix)) {
      out.push({
        kind,
        path: posix,
        status: "present",
        reasonCode: "present",
        detail: "Path is present in scan coverage.",
        hardWarning: false,
      });
      return;
    }
    const skip = input.skipByPath.get(posix);
    if (skip) {
      const hard = kind === "tests" || kind === "docs" || kind === "security_source";
      out.push({
        kind,
        path: posix,
        status: input.partial && skip.reason === "breaker" ? "truncated" : "excluded",
        reasonCode: skip.reason,
        detail: skip.detail,
        hardWarning: hard,
      });
      return;
    }
    // not indexed and no skip record — missing or extension filtered
    out.push({
      kind,
      path: posix,
      status: "missing",
      reasonCode: "not_found",
      detail: "Path was not found in the scan result (absent on disk or not selected).",
      hardWarning: kind === "tests" || kind === "docs" || kind === "security_source",
    });
  };

  for (const p of requested.paths ?? []) {
    considerPath(p, "path");
  }

  if (requested.kinds?.includes("tests")) {
    const testPaths = [...input.indexedPaths].filter((p) =>
      /(?:^|\/)(?:tests?|__tests__)(?:\/|$)/i.test(p) || /\.(?:test|spec)\./i.test(p)
    );
    if (testPaths.length === 0) {
      // Check if any skip looks like tests
      const testSkips = [...input.skipByPath.entries()].filter(([p]) =>
        /(?:^|\/)(?:tests?|__tests__)(?:\/|$)/i.test(p)
      );
      if (testSkips.length > 0) {
        const [p, skip] = testSkips[0]!;
        out.push({
          kind: "tests",
          path: p,
          status: "excluded",
          reasonCode: skip.reason,
          detail: skip.detail,
          hardWarning: true,
        });
      } else {
        out.push({
          kind: "tests",
          status: "missing",
          reasonCode: "not_found",
          detail: "No test paths were indexed and none were recorded as policy-excluded.",
          hardWarning: true,
        });
      }
    }
  }

  if (requested.kinds?.includes("docs")) {
    const docPaths = [...input.indexedPaths].filter((p) =>
      /(?:^|\/)docs(?:\/|$)/i.test(p) || /\.md$/i.test(p)
    );
    if (docPaths.length === 0) {
      const docSkips = [...input.skipByPath.entries()].filter(([p]) =>
        /(?:^|\/)docs(?:\/|$)/i.test(p)
      );
      if (docSkips.length > 0) {
        const [p, skip] = docSkips[0]!;
        out.push({
          kind: "docs",
          path: p,
          status: "excluded",
          reasonCode: skip.reason,
          detail: skip.detail,
          hardWarning: true,
        });
      }
    }
  }

  return out;
}

export function SCAN_POLICY_HELP_LINES(): string[] {
  return [
    "Scan policy (shared by offline graph commands):",
    "  --ignore-sources <list>   Default: gitignore,oagignore (dockerignore OFF)",
    "  --include <pattern>       Repeatable. Overrides ignore sources + global/nested defaults",
    "                            (not containment, .git metadata, or --exclude).",
    "  --exclude <pattern>       Repeatable. Wins over --include.",
    "  --include-nested-repositories",
    "                            Allow traversal into nested checkouts that are not otherwise",
    "                            ignored. Does not override .gitignore/--exclude. Never scans .git.",
  ];
}
