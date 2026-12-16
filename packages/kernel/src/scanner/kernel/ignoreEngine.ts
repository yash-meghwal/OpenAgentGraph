import fs from "fs/promises";
import path from "path";
import type { IgnoreRule, SkipDiagnostic, SkipReason } from "@openagentgraph/shared";
import { BASE_SKIPPED_DIRECTORIES, normalizeScannerProjectPath } from "../scannerHygiene.js";
import {
  DEFAULT_SCAN_IGNORE_SOURCES,
  type ScanIgnoreSourceId,
} from "../../scanPolicy.js";

export const IGNORE_ENGINE_VERSION = "1.3";

/**
 * Workspace-root handoff report written by OAG exports. It is generated navigation output,
 * not source, so scanning and fingerprinting skip it by default (explicit --include may opt in).
 * Nested user files with the same name are unaffected.
 */
export const GENERATED_ROOT_HANDOFF_PATH = "GRAPH_REPORT.md";

const IGNORE_FILE_SPECS = [
  { fileName: ".gitignore", source: "gitignore" as const },
  { fileName: ".dockerignore", source: "dockerignore" as const },
  { fileName: ".oagignore", source: "oagignore" as const },
] as const;

export type CompiledIgnorePattern = {
  source: IgnoreRule["source"];
  raw: string;
  rootRelativePath: string;
  scopeDirectory: string;
  regex: RegExp;
  relativeRegex: RegExp;
  directoriesOnly: boolean;
  negated: boolean;
  anchored: boolean;
};

export type SkipDecision = {
  reason: SkipReason;
  detail: string;
  pattern?: string;
};

function escapeRegex(value: string) {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function wildcardToRegex(pattern: string) {
  return pattern
    .split("**")
    .map((segment) => escapeRegex(segment).replace(/\\\*/g, "[^/]*").replace(/\\\?/g, "[^/]"))
    .join(".*");
}

function compileIgnorePattern(input: {
  source: IgnoreRule["source"];
  rawLine: string;
  rootRelativePath: string;
  scopeDirectory?: string;
}): CompiledIgnorePattern | undefined {
  let line = input.rawLine.trim();
  if (!line || line.startsWith("#")) return undefined;

  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1).trim();
    if (!line) return undefined;
  }

  let directoriesOnly = false;
  if (line.endsWith("/")) {
    directoriesOnly = true;
    line = line.slice(0, -1);
  }

  const anchored = line.startsWith("/");
  if (anchored) line = line.slice(1);

  const regexBody = wildcardToRegex(line);
  const regex = anchored
    ? new RegExp(`^${regexBody}(?:$|/)`)
    : new RegExp(`(?:^|/)${regexBody}(?:$|/)`);
  const relativeRegex = anchored
    ? new RegExp(`^${regexBody}(?:$|/)`)
    : new RegExp(`(?:^|/)${regexBody}(?:$|/)`);

  return {
    source: input.source,
    raw: input.rawLine.trim(),
    rootRelativePath: input.rootRelativePath,
    scopeDirectory: input.scopeDirectory ?? ".",
    regex,
    relativeRegex,
    directoriesOnly,
    negated,
    anchored,
  };
}

export function parseIgnoreFileContent(input: {
  source: IgnoreRule["source"];
  content: string;
  rootRelativePath: string;
  scopeDirectory?: string;
}): { rules: IgnoreRule[]; patterns: CompiledIgnorePattern[] } {
  const rules: IgnoreRule[] = [];
  const patterns: CompiledIgnorePattern[] = [];
  for (const rawLine of input.content.split(/\r?\n/)) {
    const compiled = compileIgnorePattern({
      source: input.source,
      rawLine,
      rootRelativePath: input.rootRelativePath,
      scopeDirectory: input.scopeDirectory,
    });
    if (!compiled) continue;
    rules.push({
      source: input.source,
      pattern: compiled.raw,
      rootRelativePath: input.rootRelativePath,
    });
    patterns.push(compiled);
  }
  return { rules, patterns };
}

function globalRules(): IgnoreRule[] {
  return BASE_SKIPPED_DIRECTORIES.map((directory) => ({
    source: "global",
    pattern: `${directory}/`,
    rootRelativePath: ".",
  }));
}

function matchesGlobalDirectory(segment: string) {
  return BASE_SKIPPED_DIRECTORIES.includes(segment as (typeof BASE_SKIPPED_DIRECTORIES)[number]);
}

function pathRelativeToScope(normalizedPath: string, scopeDirectory: string) {
  if (scopeDirectory === ".") return normalizedPath;
  if (normalizedPath === scopeDirectory) return "";
  if (normalizedPath.startsWith(`${scopeDirectory}/`)) {
    return normalizedPath.slice(scopeDirectory.length + 1);
  }
  return null;
}

export function patternMatchesScopedPath(
  pattern: CompiledIgnorePattern,
  normalizedPath: string,
  isDirectory: boolean
) {
  const relativePath = pathRelativeToScope(normalizedPath, pattern.scopeDirectory);
  if (relativePath === null) return false;

  if (pattern.directoriesOnly) {
    const directoryPattern = pattern.raw
      .replace(/^!/, "")
      .trim()
      .replace(/\/$/, "")
      .replace(/^\//, "");
    if (pattern.anchored) {
      return relativePath === directoryPattern || relativePath.startsWith(`${directoryPattern}/`);
    }
    return (
      relativePath === directoryPattern
      || relativePath.startsWith(`${directoryPattern}/`)
      || relativePath.includes(`/${directoryPattern}/`)
      || relativePath.endsWith(`/${directoryPattern}`)
    );
  }

  if (!relativePath) return isDirectory && pattern.relativeRegex.test("");
  return pattern.relativeRegex.test(relativePath);
}

function globalSegmentDecision(normalizedPath: string): SkipDecision | null {
  const segments = normalizedPath.split("/").filter(Boolean);
  for (const segment of segments) {
    if (matchesGlobalDirectory(segment)) {
      return {
        reason: "global",
        detail: `Skipped because '${segment}' is an OAG global generated/cache directory. Gitignore negation cannot override global skips.`,
        pattern: segment,
      };
    }
  }
  return null;
}

export class IgnoreEngine {
  readonly version = IGNORE_ENGINE_VERSION;
  readonly rules: IgnoreRule[];
  private readonly patterns: CompiledIgnorePattern[];
  private readonly loadedIgnoreDirectories = new Set<string>();
  readonly selectedSources: readonly ScanIgnoreSourceId[];
  /** Presence/rule counts for diagnostics (filled during enterDirectory). */
  readonly sourceFileStats = new Map<ScanIgnoreSourceId, { path: string; present: boolean; ruleCount: number }>();
  /**
   * Selected ignore files (root or nested) that exist but could not be read. Their rules are
   * unknown, so evidence built on this engine is incomplete. Genuinely missing files are not listed.
   */
  readonly unreadableIgnoreFiles: string[] = [];

  constructor(input: {
    rules: IgnoreRule[];
    patterns: CompiledIgnorePattern[];
    selectedSources?: readonly ScanIgnoreSourceId[];
  }) {
    this.rules = input.rules;
    this.patterns = input.patterns;
    this.selectedSources = input.selectedSources ?? DEFAULT_SCAN_IGNORE_SOURCES;
  }

  /**
   * Load ignore files. Default selected sources are gitignore+oagignore (dockerignore off).
   * Source-compatible: IgnoreEngine.load(root) uses new defaults.
   */
  static async load(
    workspaceRoot: string,
    options?: { sources?: readonly ScanIgnoreSourceId[] }
  ): Promise<IgnoreEngine> {
    const sources = options?.sources ?? DEFAULT_SCAN_IGNORE_SOURCES;
    const engine = new IgnoreEngine({
      rules: [...globalRules()],
      patterns: [],
      selectedSources: sources,
    });
    await engine.enterDirectory(".", path.resolve(workspaceRoot));
    return engine;
  }

  async enterDirectory(projectDirectory: string, absoluteDirectory: string): Promise<void> {
    const normalizedDir = projectDirectory === "." ? "." : normalizeScannerProjectPath(projectDirectory);
    if (this.loadedIgnoreDirectories.has(normalizedDir)) return;
    this.loadedIgnoreDirectories.add(normalizedDir);

    const selected = new Set(this.selectedSources);
    for (const spec of IGNORE_FILE_SPECS) {
      if (!selected.has(spec.source)) continue;
      const absolutePath = path.join(absoluteDirectory, spec.fileName);
      const rootRelativePath = normalizedDir === "."
        ? spec.fileName
        : `${normalizedDir}/${spec.fileName}`;
      try {
        const content = await fs.readFile(absolutePath, "utf8");
        const parsed = parseIgnoreFileContent({
          source: spec.source,
          content,
          rootRelativePath,
          scopeDirectory: normalizedDir,
        });
        this.rules.push(...parsed.rules);
        this.patterns.push(...parsed.patterns);
        if (normalizedDir === ".") {
          this.sourceFileStats.set(spec.source, {
            path: rootRelativePath,
            present: true,
            ruleCount: parsed.rules.length,
          });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          this.unreadableIgnoreFiles.push(rootRelativePath);
        }
        if (normalizedDir === ".") {
          this.sourceFileStats.set(spec.source, {
            path: rootRelativePath,
            present: false,
            ruleCount: 0,
          });
        }
      }
    }
  }

  /** Ignore-file match only (gitignore/oagignore/dockerignore patterns). Global rules excluded. */
  ignoreFileSkipDecision(projectPath: string, isDirectory: boolean): SkipDecision | null {
    const normalized = normalizeScannerProjectPath(projectPath);
    if (!normalized || normalized === ".") return null;

    let ignored = false;
    let lastMatch: SkipDecision | null = null;
    for (const pattern of this.patterns) {
      if (!patternMatchesScopedPath(pattern, normalized, isDirectory)) continue;
      if (pattern.negated) {
        ignored = false;
        lastMatch = null;
        continue;
      }
      ignored = true;
      lastMatch = {
        reason: pattern.source,
        detail: `Skipped by ${pattern.source} rule '${pattern.raw}' from ${pattern.rootRelativePath}.`,
        pattern: pattern.raw,
      };
    }
    return ignored ? lastMatch : null;
  }

  /** Global generated/cache directory skip (BASE_SKIPPED_DIRECTORIES), excluding .git (handled as git_metadata). */
  globalDefaultSkipDecision(projectPath: string): SkipDecision | null {
    const normalized = normalizeScannerProjectPath(projectPath);
    if (!normalized || normalized === ".") return null;
    if (normalized.toLowerCase() === GENERATED_ROOT_HANDOFF_PATH.toLowerCase()) {
      return {
        reason: "global",
        detail: `Skipped because root ${GENERATED_ROOT_HANDOFF_PATH} is OAG-generated handoff output, not source. Explicit --include may override.`,
        pattern: GENERATED_ROOT_HANDOFF_PATH,
      };
    }
    const segments = normalized.split("/").filter(Boolean);
    for (const segment of segments) {
      if (segment.toLowerCase() === ".git") continue; // handled as git_metadata
      if (matchesGlobalDirectory(segment)) {
        return {
          reason: "global",
          detail: `Skipped because '${segment}' is an OAG global generated/cache directory. Explicit --include may override.`,
          pattern: segment,
        };
      }
    }
    return null;
  }

  /**
   * Legacy combined skip: global defaults then ignore-file patterns.
   * Prefer scan-policy precedence in collectFiles; kept for unit tests / callers.
   */
  shouldSkip(projectPath: string, isDirectory: boolean): SkipDecision | null {
    const normalized = normalizeScannerProjectPath(projectPath);
    if (!normalized || normalized === ".") return null;

    // Unconditional .git metadata (case-insensitive segment)
    if (normalized.split("/").filter(Boolean).some((s) => s.toLowerCase() === ".git")) {
      return {
        reason: "git_metadata" as SkipReason,
        detail: "Skipped because path is or is under a .git metadata entry.",
        pattern: ".git",
      };
    }

    const globalDecision = this.globalDefaultSkipDecision(normalized);
    if (globalDecision) return globalDecision;

    return this.ignoreFileSkipDecision(normalized, isDirectory);
  }

  recordSkip(
    counts: Map<SkipReason, number>,
    diagnostics: SkipDiagnostic[],
    input: { path: string; decision: SkipDecision; maxDiagnostics?: number }
  ) {
    counts.set(input.decision.reason, (counts.get(input.decision.reason) ?? 0) + 1);
    const limit = input.maxDiagnostics ?? 20;
    if (diagnostics.length < limit) {
      diagnostics.push({
        path: input.path,
        reason: input.decision.reason,
        detail: input.decision.detail,
      });
    }
  }

  skippedCountsRecord(counts: Map<SkipReason, number>) {
    return Object.fromEntries(
      [...counts.entries()].sort((left, right) => left[0].localeCompare(right[0]))
    ) as Partial<Record<SkipReason, number>>;
  }

  diagnosticsSummary(counts: Map<SkipReason, number>) {
    const parts = [...counts.entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([reason, count]) => `${reason}=${count}`);
    return parts.length > 0 ? `Skipped paths by reason: ${parts.join(", ")}.` : "No skipped paths recorded.";
  }
}

export async function createIgnoreEngine(workspaceRoot: string) {
  return IgnoreEngine.load(workspaceRoot);
}