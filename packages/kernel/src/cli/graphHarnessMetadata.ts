import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import type {
  AgenticSdlcScorecard,
  ContextNoiseDiagnostics,
  GraphFusionResult,
  GraphHandoffFreshnessResult,
  HarnessWorkspaceMetadata,
  UnifiedCodeGraph,
  WorkspaceKernelProfile,
} from "@openagentgraph/shared";
import {
  buildAgenticSdlcScorecard,
  evaluateContextNoise,
  evaluateGraphSpecQuality,
  summarizeEcosystemSupportForAgents,
} from "@openagentgraph/shared";

const AGENT_INSTRUCTION_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  "llms.txt",
  "LLMS.md",
  ".github/copilot-instructions.md",
] as const;

const DOC_COMMAND_SNIPPET_FILES = [
  "CONTRIBUTING.md",
  "docs/CONTRIBUTING.md",
  "docs/contributing.md",
] as const;

const TRACKED_GENERATED_PATH_PATTERNS = [
  /(?:^|\/)(?:dist|build|coverage|node_modules|\.oag)(?:\/|$)/i,
  /generated-output\.js$/i,
  /GRAPH_REPORT\.md$/i,
] as const;

const HARNESS_ALWAYS_SKIP_DIR_NAMES = new Set([
  ".git",
  ".oag",
  ".venv",
  "bin",
  "node_modules",
  "obj",
  "OAGimprovement",
  "OpenAgentGraphPro",
  "target",
]);

export type HarnessTrackedGeneratedPathsOptions = {
  graph?: UnifiedCodeGraph;
};

const WORKSPACE_PACKAGE_JSON_DIRS = [
  "packages",
  "apps",
  "libs",
  "services",
] as const;

function readTextIfExists(filePath: string) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function readPackageScriptsFromFile(packageJsonPath: string) {
  const raw = readTextIfExists(packageJsonPath);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
    return parsed.scripts;
  } catch {
    return undefined;
  }
}

function readPackageScripts(workspaceRoot: string) {
  return readPackageScriptsFromFile(path.join(workspaceRoot, "package.json"));
}

function readWorkspacePackageScripts(workspaceRoot: string) {
  const scriptsByPath: Record<string, Record<string, string>> = {};
  for (const dirName of WORKSPACE_PACKAGE_JSON_DIRS) {
    const absoluteDir = path.join(workspaceRoot, dirName);
    if (!fs.existsSync(absoluteDir)) continue;
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const relativePath = `${dirName}/${entry.name}/package.json`;
      const scripts = readPackageScriptsFromFile(path.join(workspaceRoot, relativePath));
      if (scripts && Object.keys(scripts).length > 0) {
        scriptsByPath[relativePath.replace(/\\/g, "/")] = scripts;
      }
    }
  }
  return scriptsByPath;
}

function readWorkflowTexts(workspaceRoot: string) {
  const workflowsDir = path.join(workspaceRoot, ".github", "workflows");
  const workflowTexts: Record<string, string> = {};
  if (!fs.existsSync(workflowsDir)) return workflowTexts;

  for (const entry of fs.readdirSync(workflowsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
    const relativePath = `.github/workflows/${entry.name}`;
    const text = readTextIfExists(path.join(workflowsDir, entry.name));
    if (text) workflowTexts[relativePath] = text;
  }

  return workflowTexts;
}

function readAgentInstructionTexts(workspaceRoot: string) {
  const agentInstructionTexts: Record<string, string> = {};
  for (const fileName of AGENT_INSTRUCTION_FILES) {
    const text = readTextIfExists(path.join(workspaceRoot, fileName));
    if (text) agentInstructionTexts[fileName] = text;
  }
  return agentInstructionTexts;
}

function readDocTexts(workspaceRoot: string) {
  const docTexts: Record<string, string> = {};
  for (const fileName of DOC_COMMAND_SNIPPET_FILES) {
    const text = readTextIfExists(path.join(workspaceRoot, fileName));
    if (text) docTexts[fileName] = text;
  }
  return docTexts;
}

function walkFilesMatching(
  workspaceRoot: string,
  relativeDir: string,
  matcher: (relativePath: string) => boolean,
  matches: Record<string, string> = {}
) {
  const absoluteDir = path.join(workspaceRoot, relativeDir);
  if (!fs.existsSync(absoluteDir)) return matches;

  for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    const normalized = relativePath.replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (/(?:^|\/)(?:node_modules|\.git|dist|build|bin|obj|target|\.venv)(?:\/|$)/i.test(normalized)) {
        continue;
      }
      walkFilesMatching(workspaceRoot, relativePath, matcher, matches);
      continue;
    }
    if (!matcher(normalized)) continue;
    const text = readTextIfExists(path.join(workspaceRoot, relativePath));
    if (text) matches[normalized] = text;
  }

  return matches;
}

function readNamedTexts(workspaceRoot: string, fileName: string) {
  return walkFilesMatching(workspaceRoot, "", (relativePath) => relativePath.endsWith(fileName));
}

function normalizeHarnessPath(value: string) {
  return value.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
}

function isTrackedGeneratedPath(relativePath: string) {
  const normalized = normalizeHarnessPath(relativePath);
  return TRACKED_GENERATED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function pathMatchesProtectedSegment(filePath: string, segment: string) {
  const normalized = normalizeHarnessPath(filePath);
  return normalized === segment
    || normalized.startsWith(`${segment}/`)
    || normalized.includes(`/${segment}/`);
}

type GitWorkspaceScope = {
  workspaceRoot: string;
  repoRoot: string;
  scopePrefix: string;
};

function runGitCommand(workspaceRoot: string, args: string[]) {
  return execFileSync("git", ["-C", workspaceRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runGitCommandRaw(workspaceRoot: string, args: string[]) {
  return execFileSync("git", ["-C", workspaceRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveGitWorkspaceScope(workspaceRoot: string): GitWorkspaceScope | null {
  try {
    const inWorkTree = runGitCommand(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
    if (inWorkTree !== "true") return null;

    const repoRoot = path.resolve(runGitCommand(workspaceRoot, ["rev-parse", "--show-toplevel"]));
    const resolvedWorkspace = path.resolve(workspaceRoot);
    let scopePrefix = "";
    if (resolvedWorkspace !== repoRoot) {
      scopePrefix = normalizeHarnessPath(path.relative(repoRoot, resolvedWorkspace));
      if (scopePrefix) scopePrefix = `${scopePrefix}/`;
    }

    return {
      workspaceRoot: resolvedWorkspace,
      repoRoot,
      scopePrefix,
    };
  } catch {
    return null;
  }
}

function toWorkspaceRelativeGitPath(repoRelativePath: string, scope: GitWorkspaceScope) {
  const normalized = normalizeHarnessPath(repoRelativePath);
  if (!scope.scopePrefix) return normalized;
  if (!normalized.startsWith(scope.scopePrefix)) return null;
  return normalizeHarnessPath(normalized.slice(scope.scopePrefix.length));
}

function listGitTrackedPaths(workspaceRoot: string): string[] | null {
  const scope = resolveGitWorkspaceScope(workspaceRoot);
  if (!scope) return null;

  try {
    const args = ["ls-files", "-z"];
    if (scope.scopePrefix) {
      args.push("--", scope.scopePrefix.replace(/\/$/, ""));
    }
    const output = runGitCommandRaw(scope.repoRoot, args);
    return output
      .split("\0")
      .filter(Boolean)
      .map((entry) => toWorkspaceRelativeGitPath(entry, scope))
      .filter((entry): entry is string => entry !== null);
  } catch {
    return null;
  }
}

function collectGeneratedPathsFromGraph(graph: UnifiedCodeGraph) {
  const paths: string[] = [];
  for (const node of graph.nodes) {
    const candidate = node.path ?? node.label;
    if (!candidate) continue;
    if (!["code_file", "config_file", "doc_file", "test", "asset_file"].includes(node.kind)) continue;
    const normalized = normalizeHarnessPath(candidate);
    if (isTrackedGeneratedPath(normalized)) {
      paths.push(normalized);
    }
  }
  return paths;
}

function parseGitignoreLines(gitignore: string) {
  return gitignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("!"));
}

type GitignoreFallbackRule = {
  regex: RegExp;
  /** Tested against the workspace-relative path (and its parent directories) when anchored, else against each name. */
  anchored: boolean;
  directoriesOnly: boolean;
};

function globSegmentToRegex(segment: string) {
  let source = "";
  for (const character of segment) {
    if (character === "*") source += "[^/]*";
    else if (character === "?") source += "[^/]";
    else source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return source;
}

/**
 * Approximate root-.gitignore matching for the non-Git generated-output walk; this is not Git's ignore engine.
 * Supported subset: "*" matches any run of characters other than "/" (including none), "?" exactly one such
 * character, and "**" as a whole path component any number of directories (including none); every other character
 * is literal. A leading "/" or any inner "/" anchors the pattern to the workspace root; otherwise it matches a file or
 * directory name at any depth. A trailing "/" matches directories only. Limitations: negated ("!") lines are dropped
 * by parseGitignoreLines (no re-include precedence), nested .gitignore files are not read, and lines using character
 * classes ("[...]") or backslash escapes are unsupported and match nothing.
 */
function compileGitignoreFallbackRule(line: string): GitignoreFallbackRule | null {
  let raw = line.trim();
  if (raw.includes("[") || raw.includes("\\")) return null;
  const directoriesOnly = raw.endsWith("/");
  raw = raw.replace(/\/+$/, "");
  const leadingSlash = raw.startsWith("/");
  raw = raw.replace(/^\/+/, "");
  if (!raw) return null;

  const components = raw.split("/").filter((component, index, all) => !(component === "**" && all[index - 1] === "**"));
  let source = "";
  components.forEach((component, index) => {
    const first = index === 0;
    if (component === "**") {
      if (index === components.length - 1) source += first ? ".*" : "/.*";
      else source += first ? "(?:.*/)?" : "/(?:.*/)?";
      return;
    }
    if (!first && components[index - 1] !== "**") source += "/";
    source += globSegmentToRegex(component);
  });
  return { regex: new RegExp(`^${source}$`), anchored: leadingSlash || components.length > 1, directoriesOnly };
}

function parseGitignoreFallbackRules(gitignore: string) {
  return parseGitignoreLines(gitignore)
    .map((line) => compileGitignoreFallbackRule(line))
    .filter((rule): rule is GitignoreFallbackRule => rule !== null);
}

/** A path is covered when it, or any directory above it, matches the rule. */
function gitignoreRuleCoversPath(rule: GitignoreFallbackRule, relativePath: string, isDirectory: boolean) {
  const components = normalizeHarnessPath(relativePath).split("/").filter(Boolean);
  for (let length = 1; length <= components.length; length += 1) {
    if (rule.directoriesOnly && length === components.length && !isDirectory) continue;
    const candidate = rule.anchored ? components.slice(0, length).join("/") : components[length - 1]!;
    if (rule.regex.test(candidate)) return true;
  }
  return false;
}

function isHarnessPathIgnored(relativePath: string, isDirectory: boolean, gitignoreRules: GitignoreFallbackRule[]) {
  const normalized = normalizeHarnessPath(relativePath);
  const segments = normalized.split("/");
  if (segments.some((segment) => HARNESS_ALWAYS_SKIP_DIR_NAMES.has(segment))) {
    return true;
  }
  return gitignoreRules.some((rule) => gitignoreRuleCoversPath(rule, normalized, isDirectory));
}

function walkIgnoreAwareGeneratedPaths(
  workspaceRoot: string,
  relativeDir = "",
  gitignoreRules: GitignoreFallbackRule[] = parseGitignoreFallbackRules(readTextIfExists(path.join(workspaceRoot, ".gitignore")) ?? "")
): string[] {
  const absoluteDir = path.join(workspaceRoot, relativeDir);
  if (!fs.existsSync(absoluteDir)) return [];

  const matches: string[] = [];
  for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    const normalized = normalizeHarnessPath(relativePath);
    if (isHarnessPathIgnored(normalized, entry.isDirectory(), gitignoreRules)) {
      continue;
    }
    if (entry.isDirectory()) {
      matches.push(...walkIgnoreAwareGeneratedPaths(workspaceRoot, relativePath, gitignoreRules));
      continue;
    }
    if (isTrackedGeneratedPath(normalized)) {
      matches.push(normalized);
    }
  }
  return matches;
}

export function loadHarnessWorkspaceMetadata(workspaceRoot: string): HarnessWorkspaceMetadata {
  const workspacePackageScripts = readWorkspacePackageScripts(workspaceRoot);
  return {
    readmeText: readTextIfExists(path.join(workspaceRoot, "README.md")),
    packageScripts: readPackageScripts(workspaceRoot),
    workspacePackageScripts: Object.keys(workspacePackageScripts).length > 0 ? workspacePackageScripts : undefined,
    workflowTexts: readWorkflowTexts(workspaceRoot),
    agentInstructionTexts: readAgentInstructionTexts(workspaceRoot),
    pyprojectTexts: readNamedTexts(workspaceRoot, "pyproject.toml"),
    pytestIniTexts: readNamedTexts(workspaceRoot, "pytest.ini"),
    toxIniTexts: readNamedTexts(workspaceRoot, "tox.ini"),
    cargoTomlTexts: readNamedTexts(workspaceRoot, "Cargo.toml"),
    goModTexts: readNamedTexts(workspaceRoot, "go.mod"),
    csprojTexts: readNamedTexts(workspaceRoot, ".csproj"),
    slnTexts: readNamedTexts(workspaceRoot, ".sln"),
    makefileTexts: readNamedTexts(workspaceRoot, "Makefile"),
    cmakeListsTexts: readNamedTexts(workspaceRoot, "CMakeLists.txt"),
    pubspecTexts: readNamedTexts(workspaceRoot, "pubspec.yaml"),
    gradleTexts: {
      ...readNamedTexts(workspaceRoot, "build.gradle"),
      ...readNamedTexts(workspaceRoot, "build.gradle.kts"),
    },
    mavenTexts: readNamedTexts(workspaceRoot, "pom.xml"),
    docTexts: readDocTexts(workspaceRoot),
  };
}

export type HarnessGeneratedPathEvidence = {
  /** Generated paths indexed as graph nodes. */
  indexed: string[];
  /** Generated paths `git ls-files` listed; null when Git's file list could not be obtained (state unknown). */
  gitTracked: string[] | null;
};

/** Evidence-backed generated paths only: graph nodes and Git's file list. Filesystem presence is not evidence. */
export function collectHarnessGeneratedPathEvidence(
  workspaceRoot: string,
  options: HarnessTrackedGeneratedPathsOptions = {}
): HarnessGeneratedPathEvidence {
  const indexed = options.graph ? [...new Set(collectGeneratedPathsFromGraph(options.graph))] : [];
  const listed = listGitTrackedPaths(workspaceRoot);
  return {
    indexed,
    gitTracked: listed === null ? null : [...new Set(listed.filter((entry) => isTrackedGeneratedPath(entry)))],
  };
}

function trackedOrIndexedGeneratedPaths(evidence: HarnessGeneratedPathEvidence) {
  return [...new Set([...(evidence.gitTracked ?? []), ...evidence.indexed])];
}

/** Generated paths that Git tracks or the graph indexes. Unknown Git state adds nothing. */
export function listHarnessTrackedGeneratedPaths(
  workspaceRoot: string,
  options: HarnessTrackedGeneratedPathsOptions = {}
) {
  return trackedOrIndexedGeneratedPaths(collectHarnessGeneratedPathEvidence(workspaceRoot, options));
}

export function listHarnessRootPlanFiles(workspaceRoot: string) {
  return fs.readdirSync(workspaceRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^PLAN-[A-Z0-9.-]+\.md$/i.test(entry.name))
    .map((entry) => entry.name);
}

const GITIGNORE_PROTECTED_PATTERNS = [
  "dist/",
  "build/",
  "coverage/",
  ".oag/",
  "node_modules/",
] as const;

function gitignoreCoversPattern(gitignore: string, pattern: string) {
  const target = pattern.replace(/\/$/, "");
  const lines = parseGitignoreLines(gitignore);
  return lines.some((line) => {
    const raw = line.trim();
    const directoriesOnly = raw.endsWith("/");
    let normalized = raw.replace(/^\//, "");
    if (directoriesOnly) normalized = normalized.slice(0, -1);
    if (normalized === target) return true;

    if (raw.startsWith("**/")) {
      const suffix = raw.slice(3).replace(/\/$/, "");
      return suffix === target;
    }

    if (normalized === `${target}/**` || normalized === `${target}/*`) {
      return true;
    }

    return directoriesOnly && normalized === target;
  });
}

function gitignoreMissingPatternsFor(workspaceRoot: string, evidence: HarnessGeneratedPathEvidence): string[] {
  const gitignore = readTextIfExists(path.join(workspaceRoot, ".gitignore")) ?? "";
  // Without Git's file list, generated output present on disk (an approximate .gitignore-aware walk,
  // not the scanner's ignore engine) still shows which common generated directories .gitignore leaves
  // unprotected. This is a presence observation only; it is never reported as tracking.
  const candidates = evidence.gitTracked !== null
    ? trackedOrIndexedGeneratedPaths(evidence)
    : [...new Set([...evidence.indexed, ...walkIgnoreAwareGeneratedPaths(workspaceRoot)])];
  return GITIGNORE_PROTECTED_PATTERNS.filter((pattern) => {
    const normalized = pattern.replace(/\/$/, "");
    const trackedMatch = candidates.some((entry) => pathMatchesProtectedSegment(entry, normalized));
    return trackedMatch && !gitignoreCoversPattern(gitignore, pattern);
  });
}

export function listHarnessGitignoreMissingPatterns(
  workspaceRoot: string,
  options: HarnessTrackedGeneratedPathsOptions = {}
): string[] {
  return gitignoreMissingPatternsFor(workspaceRoot, collectHarnessGeneratedPathEvidence(workspaceRoot, options));
}

export function buildHarnessContextNoiseDiagnostics(
  workspaceRoot: string,
  graph: UnifiedCodeGraph,
  options: {
    metadata?: HarnessWorkspaceMetadata;
    kernelProfile?: WorkspaceKernelProfile;
  } = {}
): ContextNoiseDiagnostics {
  const metadata = options.metadata ?? loadHarnessWorkspaceMetadata(workspaceRoot);
  const specQuality = evaluateGraphSpecQuality(graph, { metadata });
  const ecosystemLimitations = summarizeEcosystemSupportForAgents({
    graph,
    kernelProfile: options.kernelProfile,
  })
    .filter((row) => row.tier === "T2" || row.tier === "T3")
    .map((row) => `${row.scannerId} (${row.tier}): ${row.limitation}`);

  const rootPlanFiles = listHarnessRootPlanFiles(workspaceRoot);
  const largeFilePaths: string[] = [];
  for (const relative of rootPlanFiles) {
    try {
      const absolute = path.join(workspaceRoot, relative);
      const stat = fs.statSync(absolute);
      if (stat.isFile() && stat.size >= 32_768) {
        largeFilePaths.push(relative.replace(/\\/g, "/"));
      }
    } catch {
      // ignore missing plan files
    }
  }

  const generatedEvidence = collectHarnessGeneratedPathEvidence(workspaceRoot, { graph });
  return {
    trackedGeneratedPaths: trackedOrIndexedGeneratedPaths(generatedEvidence),
    ...(generatedEvidence.gitTracked !== null ? { gitTrackedGeneratedPaths: generatedEvidence.gitTracked } : {}),
    rootPlanFiles,
    largeFilePaths: largeFilePaths.length > 0 ? largeFilePaths : undefined,
    gitignoreMissingPatterns: gitignoreMissingPatternsFor(workspaceRoot, generatedEvidence),
    instructionConflicts: specQuality.conflicts.map((conflict) => conflict.detail),
    ecosystemLimitations,
  };
}

export function evaluateHarnessContextNoise(
  workspaceRoot: string,
  graph: UnifiedCodeGraph,
  options: {
    metadata?: HarnessWorkspaceMetadata;
    kernelProfile?: WorkspaceKernelProfile;
  } = {}
) {
  const contextNoiseDiagnostics = buildHarnessContextNoiseDiagnostics(workspaceRoot, graph, options);
  const contextNoise = evaluateContextNoise(graph, contextNoiseDiagnostics);
  return { contextNoise, contextNoiseDiagnostics };
}

export function buildWorkspaceAgenticSdlcScorecard(
  workspaceRoot: string,
  graph: UnifiedCodeGraph,
  options: {
    metadata?: HarnessWorkspaceMetadata;
    kernelProfile?: WorkspaceKernelProfile;
    handoffFreshness?: GraphHandoffFreshnessResult;
    fusion?: GraphFusionResult;
    updateBenchmarkOk?: boolean;
  } = {}
): AgenticSdlcScorecard {
  const metadata = options.metadata ?? loadHarnessWorkspaceMetadata(workspaceRoot);
  const { contextNoise } = evaluateHarnessContextNoise(workspaceRoot, graph, {
    metadata,
    kernelProfile: options.kernelProfile,
  });
  return buildAgenticSdlcScorecard({
    workspaceRoot,
    graph,
    kernelProfile: options.kernelProfile,
    metadata,
    handoffFreshness: options.handoffFreshness,
    fusion: options.fusion,
    contextNoise,
    updateBenchmarkOk: options.updateBenchmarkOk,
  });
}