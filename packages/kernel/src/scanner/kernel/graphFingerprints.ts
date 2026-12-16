import { createHash } from "crypto";
import { existsSync } from "fs";
import fs from "fs/promises";
import path from "path";
import type { GraphFileFingerprint } from "@openagentgraph/shared";
import {
  isEcosystemConfigFileName,
  isProductGraphScannableExtension,
  isTypeScriptScannableExtension,
  markerProjectTypeForPath,
  normalizeScannerProjectPath,
  pathContainsSkippedDirectory,
} from "../scannerHygiene.js";
import { IgnoreEngine } from "./ignoreEngine.js";
import {
  canonicalPathKey,
  collectTsconfigInputCoverage,
  SEMANTIC_TSCONFIG_CANDIDATE_PATTERN,
  type TsconfigInputRecord,
  type UncoveredConfigInput,
} from "./tsconfigInputs.js";
import {
  createDefaultScanPolicy,
  findMatchingPattern,
  hasGitMetadataSegment,
  isGitMetadataName,
  isNestedRepositoryRoot,
  type ScanPolicy,
} from "../../scanPolicy.js";

async function safeRealpath(value: string) {
  try {
    return await fs.realpath(value);
  } catch {
    return path.resolve(value);
  }
}

function isInsideOrSameRoot(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function hashFile(absolutePath: string, sizeBytes: number, mtimeMs: number): Promise<GraphFileFingerprint | undefined> {
  try {
    const body = await fs.readFile(absolutePath);
    return {
      path: "",
      sizeBytes,
      mtimeMs,
      contentHash: createHash("sha256").update(body).digest("hex"),
    };
  } catch {
    return undefined;
  }
}

export async function collectWorkspaceFileFingerprints(
  workspaceRoot: string,
  options?: { scanPolicy?: ScanPolicy }
): Promise<{
  files: GraphFileFingerprint[];
  ignoreRuleFingerprint: string;
  /** TypeScript configuration inputs semantic scanning consumes (tsconfig candidates and their transitive `extends`). */
  configInputs: TsconfigInputRecord[];
  /** Consumed configuration inputs outside the workspace or scan policy; they were not read. */
  uncoveredInputs: UncoveredConfigInput[];
  /**
   * False when any directory, candidate file, selected ignore file, or configuration input could
   * not be read or covered; the inventory is then partial.
   */
  complete: boolean;
  /** Workspace-relative paths that could not be listed, stat'ed, or read. */
  unreadablePaths: string[];
}> {
  const realRoot = await safeRealpath(workspaceRoot);
  const policy = options?.scanPolicy ?? createDefaultScanPolicy();
  const ignoreEngine = await IgnoreEngine.load(realRoot, { sources: policy.ignoreSources });
  const pending = [{ absolutePath: realRoot, depth: 0 }];
  const files: GraphFileFingerprint[] = [];
  const unreadablePaths: string[] = [];
  const traversedDirectories = new Set<string>();
  const tsconfigCandidates: Array<{ absolutePath: string; directory: string }> = [];
  const skippedByPolicy = (projectPath: string, isDirectory: boolean) => {
    if (hasGitMetadataSegment(projectPath) || isGitMetadataName(path.posix.basename(projectPath))) return true;
    if (findMatchingPattern(policy.excludes, projectPath)) return true;
    if (findMatchingPattern(policy.includes, projectPath)) return false;
    return Boolean(
      ignoreEngine.ignoreFileSkipDecision(projectPath, isDirectory)
      || ignoreEngine.globalDefaultSkipDecision(projectPath)
    );
  };

  while (pending.length > 0) {
    const current = pending.shift();
    if (!current) break;

    const currentProjectPath = normalizeScannerProjectPath(path.relative(realRoot, current.absolutePath)) || ".";
    await ignoreEngine.enterDirectory(currentProjectPath, current.absolutePath);

    let entries;
    try {
      entries = await fs.readdir(current.absolutePath, { withFileTypes: true });
    } catch {
      unreadablePaths.push(currentProjectPath);
      continue;
    }
    traversedDirectories.add(canonicalPathKey(currentProjectPath));

    for (const entry of entries) {
      const absolutePath = path.join(current.absolutePath, entry.name);
      const projectPath = normalizeScannerProjectPath(path.relative(realRoot, absolutePath));

      // Semantic scanning parses every tsconfig candidate in an ancestor directory of a TS/JS
      // file regardless of ignore rules, so remember candidates before policy filtering.
      if (entry.isFile() && SEMANTIC_TSCONFIG_CANDIDATE_PATTERN.test(entry.name) && !pathContainsSkippedDirectory(projectPath)) {
        tsconfigCandidates.push({ absolutePath, directory: currentProjectPath });
      }

      const realPath = await safeRealpath(absolutePath);
      if (!isInsideOrSameRoot(realRoot, realPath)) continue;
      if (skippedByPolicy(projectPath, entry.isDirectory())) continue;
      const included = Boolean(findMatchingPattern(policy.includes, projectPath));
      if (entry.isDirectory() && !included && !policy.includeNestedRepositories) {
        if (await isNestedRepositoryRoot(absolutePath)) continue;
      }

      if (entry.isDirectory()) {
        pending.push({ absolutePath, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;

      const extension = path.extname(entry.name).toLowerCase();
      // Project markers (package.json, tsconfig*.json, *.csproj, ...) shape detection and semantic
      // resolution, so they are material inputs even when their extension is not indexed as source.
      if (
        !isProductGraphScannableExtension(extension)
        && !isEcosystemConfigFileName(entry.name)
        && !markerProjectTypeForPath(projectPath, entry.name)
      ) {
        continue;
      }

      let stat;
      try {
        stat = await fs.stat(absolutePath);
      } catch {
        unreadablePaths.push(projectPath);
        continue;
      }

      const fingerprint = await hashFile(absolutePath, stat.size, stat.mtimeMs.valueOf());
      if (!fingerprint) {
        unreadablePaths.push(projectPath);
        continue;
      }
      files.push({ ...fingerprint, path: projectPath });
    }
  }

  // Config candidates semantic scanning parses: those in ancestor directories of TS/JS inputs.
  const semanticDirectories = new Set<string>();
  for (const file of files) {
    if (!isTypeScriptScannableExtension(path.posix.extname(file.path))) continue;
    let directory = path.posix.dirname(file.path);
    while (!semanticDirectories.has(canonicalPathKey(directory))) {
      semanticDirectories.add(canonicalPathKey(directory));
      if (directory === ".") break;
      directory = path.posix.dirname(directory);
    }
  }
  const configCoverage = collectTsconfigInputCoverage({
    realRoot,
    configPaths: tsconfigCandidates
      .filter((candidate) => semanticDirectories.has(canonicalPathKey(candidate.directory)))
      .map((candidate) => candidate.absolutePath),
    isReadable: (projectPath) => {
      const segments = projectPath.split("/");
      for (let index = 1; index < segments.length; index += 1) {
        const directory = segments.slice(0, index).join("/");
        if (traversedDirectories.has(canonicalPathKey(directory))) continue;
        // An absent directory holds nothing to read; an existing one the walk did not enter was
        // skipped by policy (or is a link), so nothing beneath it may be read.
        return !existsSync(path.join(realRoot, directory));
      }
      return !skippedByPolicy(projectPath, false);
    },
  });
  unreadablePaths.push(...ignoreEngine.unreadableIgnoreFiles, ...configCoverage.unreadable);

  return {
    complete: unreadablePaths.length === 0 && configCoverage.uncovered.length === 0,
    unreadablePaths: [...new Set(unreadablePaths)].sort(),
    configInputs: configCoverage.inputs,
    uncoveredInputs: configCoverage.uncovered,
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
    ignoreRuleFingerprint: createHash("sha256")
      .update(
        ignoreEngine.rules
          .map((rule) => `${rule.source}|${rule.rootRelativePath}|${rule.pattern}`)
          .sort()
          .join("\n")
      )
      .digest("hex"),
  };
}