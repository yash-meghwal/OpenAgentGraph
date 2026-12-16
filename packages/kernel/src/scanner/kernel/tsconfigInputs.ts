import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import ts from "typescript";
import { normalizeScannerProjectPath } from "../scannerHygiene.js";

/** tsconfig names semantic scanning discovers in the ancestor directories of TS/JS files. */
export const SEMANTIC_TSCONFIG_CANDIDATE_PATTERN = /^tsconfig(?:[.-].*)?\.json$/i;

export type SemanticTsconfigParse =
  | { ok: false; readError: ts.Diagnostic }
  | { ok: true; parsed: ts.ParsedCommandLine };

/**
 * The TypeScript configuration parse used by semantic scanning: read the candidate, then let
 * TypeScript resolve its (transitive) `extends` through `host`. Freshness fingerprinting runs this
 * same call through a recording host, so it covers exactly the configuration files TypeScript
 * reads instead of approximating TypeScript's resolver.
 */
export function parseSemanticTsconfig(configPath: string, host: ts.ParseConfigHost): SemanticTsconfigParse {
  const readResult = ts.readConfigFile(configPath, (fileName) => host.readFile(fileName));
  if (readResult.error) return { ok: false, readError: readResult.error };
  return {
    ok: true,
    parsed: ts.parseJsonConfigFileContent(
      readResult.config,
      host,
      path.dirname(configPath),
      {
        allowJs: true,
        checkJs: false,
        noEmit: true,
        skipLibCheck: true,
      },
      configPath
    ),
  };
}

/** A configuration file TypeScript read, or probed for, while parsing a tsconfig candidate. */
export interface TsconfigInputRecord {
  /** Workspace-relative path; the on-disk spelling when the file exists. */
  path: string;
  exists: boolean;
  /** SHA-256 of the exact bytes read; absent for an existence-only probe. */
  contentHash?: string;
}

export type UncoveredConfigInputReason = "outside-workspace" | "excluded-by-policy" | "linked" | "parse-exception";

/** A configuration input TypeScript would consume that cannot be read under the workspace policy. */
export interface UncoveredConfigInput {
  /** Workspace-relative path (may start with `../`), or `<outside-workspace>` on another volume. */
  path: string;
  reason: UncoveredConfigInputReason;
}

export interface TsconfigInputCoverage {
  inputs: TsconfigInputRecord[];
  uncovered: UncoveredConfigInput[];
  unreadable: string[];
}

/** Path identity key: case-folded where the file system is case-insensitive. */
export function canonicalPathKey(value: string) {
  return ts.sys.useCaseSensitiveFileNames ? value : value.toLowerCase();
}

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isMissing(error: unknown) {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function relativeInside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return undefined;
  }
  return normalizeScannerProjectPath(relative);
}

function outsideLabel(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return path.isAbsolute(relative) ? "<outside-workspace>" : normalizeScannerProjectPath(relative);
}

/** Decode bytes the way ts.sys.readFile does (UTF-16 BE/LE and UTF-8 byte-order marks). */
function decodeLikeTypeScript(bytes: Buffer) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(0, bytes.length & ~1));
    swapped.swap16();
    return swapped.toString("utf16le", 2);
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.toString("utf8", 3);
  return bytes.toString("utf8");
}

/**
 * Record the configuration inputs semantic scanning consumes for the given tsconfig candidates:
 * each candidate and every transitive `extends` target, including probes that found nothing.
 *
 * Reads stay inside the workspace real root and the caller's scan policy. Anything TypeScript
 * would consume beyond that (external paths, links, ignored or skipped paths such as node_modules
 * packages) is reported as uncovered and is not read; read failures are reported as unreadable.
 * Either makes the caller's evidence incomplete.
 */
export function collectTsconfigInputCoverage(input: {
  realRoot: string;
  configPaths: readonly string[];
  /** Whether a workspace-relative path may be read under the caller's scan policy. */
  isReadable: (projectPath: string) => boolean;
}): TsconfigInputCoverage {
  const records = new Map<string, TsconfigInputRecord>();
  const uncovered = new Map<string, UncoveredConfigInput>();
  const unreadable = new Set<string>();
  const markUncovered = (entry: UncoveredConfigInput) => {
    uncovered.set(`${entry.reason}|${canonicalPathKey(entry.path)}`, entry);
  };
  const note = (record: TsconfigInputRecord) => {
    const key = canonicalPathKey(record.path);
    if (records.get(key)?.contentHash && !record.contentHash) return;
    records.set(key, record);
  };

  const locate = (fileName: string) => {
    const absolutePath = path.resolve(fileName);
    const lexical = relativeInside(input.realRoot, absolutePath);
    if (lexical === undefined) {
      markUncovered({ path: outsideLabel(input.realRoot, absolutePath), reason: "outside-workspace" });
      return undefined;
    }
    let projectPath = lexical;
    try {
      const real = relativeInside(input.realRoot, fs.realpathSync.native(absolutePath));
      if (real === undefined) {
        markUncovered({ path: lexical, reason: "outside-workspace" });
        return undefined;
      }
      if (canonicalPathKey(real) !== canonicalPathKey(lexical)) {
        markUncovered({ path: lexical, reason: "linked" });
        return undefined;
      }
      projectPath = real;
    } catch (error) {
      if (!isMissing(error)) {
        unreadable.add(lexical);
        return undefined;
      }
    }
    if (!input.isReadable(projectPath)) {
      markUncovered({ path: projectPath, reason: "excluded-by-policy" });
      return undefined;
    }
    return { projectPath, absolutePath };
  };

  const host: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    // Source-file enumeration is not a configuration input (indexed files are fingerprinted
    // separately), so no directory is listed while recording.
    readDirectory: () => [],
    fileExists(fileName) {
      const located = locate(fileName);
      if (!located) return false;
      let exists = false;
      try {
        exists = fs.statSync(located.absolutePath, { throwIfNoEntry: false })?.isFile() ?? false;
      } catch (error) {
        if (!isMissing(error)) {
          unreadable.add(located.projectPath);
          return false;
        }
      }
      note({ path: located.projectPath, exists });
      return exists;
    },
    readFile(fileName) {
      const located = locate(fileName);
      if (!located) return undefined;
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(located.absolutePath);
      } catch (error) {
        if (isMissing(error) || errorCode(error) === "EISDIR") {
          note({ path: located.projectPath, exists: false });
        } else {
          unreadable.add(located.projectPath);
        }
        return undefined;
      }
      note({ path: located.projectPath, exists: true, contentHash: createHash("sha256").update(bytes).digest("hex") });
      return decodeLikeTypeScript(bytes);
    },
  };

  for (const configPath of input.configPaths) {
    try {
      parseSemanticTsconfig(configPath, host);
    } catch {
      const absolutePath = path.resolve(configPath);
      markUncovered({
        path: relativeInside(input.realRoot, absolutePath) ?? outsideLabel(input.realRoot, absolutePath),
        reason: "parse-exception",
      });
    }
  }

  return {
    inputs: [...records.values()].sort((left, right) => left.path.localeCompare(right.path)),
    uncovered: [...uncovered.values()].sort((left, right) =>
      left.path.localeCompare(right.path) || left.reason.localeCompare(right.reason)),
    unreadable: [...unreadable].sort(),
  };
}
