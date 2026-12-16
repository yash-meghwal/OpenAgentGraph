import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";
import type { GraphFileFingerprint, GraphHandoffFreshnessResult } from "@openagentgraph/shared";
import { collectWorkspaceFileFingerprints } from "../scanner/kernel/graphFingerprints.js";
import { GRAPH_INCREMENTAL_TOOL_VERSION } from "../scanner/kernel/graphIncrementalScan.js";
import type { TsconfigInputRecord, UncoveredConfigInput } from "../scanner/kernel/tsconfigInputs.js";
import { isPathInsideRoot } from "../productGraphHandoffTrust.js";
import { createDefaultScanPolicy, type ScanPolicy } from "../scanPolicy.js";

/**
 * Content binding for the handoff report.
 *
 * When an export writes the report, it also writes `.oag/handoff-freshness.json`, which records
 * the SHA-256 of the exact report bytes and a digest of the material inputs (workspace-relative
 * path + content hash of every indexed file, the TypeScript configuration files semantic scanning
 * reads including transitive `extends`, ignore rules, and scanner/ignore tool version), captured
 * before the scan that produced the report. Freshness is later proven only when the report bytes
 * still match and the recomputed inputs are identical. Timestamps are never used.
 *
 * Schema /2 added configuration inputs to the digest. A /1 binding covers less, so it is reported
 * as unsupported (unverified) rather than accepted because its narrower digest still matches.
 */
export const HANDOFF_BINDING_SCHEMA_VERSION = "oag.handoff-binding/2";
export const HANDOFF_BINDING_RELATIVE_PATH = ".oag/handoff-freshness.json";

export interface HandoffInputEvidence {
  files: GraphFileFingerprint[];
  ignoreRuleFingerprint: string;
  configInputs: TsconfigInputRecord[];
  complete: boolean;
  unreadablePaths: string[];
  uncoveredInputs?: UncoveredConfigInput[];
}

/** Scan-policy fields that change the indexed input set; query-only fields are excluded. */
type MaterialScanPolicy = Pick<ScanPolicy, "ignoreSources" | "includes" | "excludes" | "includeNestedRepositories">;

interface HandoffBinding {
  schemaVersion: string;
  handoffPath: string;
  reportSha256: string;
  reportBytes: number;
  incrementalToolVersion: string;
  ignoreRuleFingerprint: string;
  inputDigest: string;
  inputFileCount: number;
  configInputCount: number;
  materialScanPolicy: MaterialScanPolicy;
  boundAt: string;
}

type FreshnessStatus = NonNullable<GraphHandoffFreshnessResult["status"]>;

function normalizeRelative(value: string) {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

function sha256(data: Buffer | string) {
  return createHash("sha256").update(data).digest("hex");
}

function materialScanPolicyOf(policy: ScanPolicy): MaterialScanPolicy {
  return {
    ignoreSources: [...policy.ignoreSources].sort(),
    includes: policy.includes.map((pattern) => ({ ...pattern })),
    excludes: policy.excludes.map((pattern) => ({ ...pattern })),
    includeNestedRepositories: policy.includeNestedRepositories,
  };
}

/** Digest of material inputs. The bound report itself is never part of its own inputs. */
function computeInputDigest(evidence: HandoffInputEvidence, handoffPath: string) {
  const excluded = normalizeRelative(handoffPath).toLowerCase();
  const files = evidence.files
    .filter((file) => normalizeRelative(file.path).toLowerCase() !== excluded)
    .map((file) => [normalizeRelative(file.path), file.contentHash] as const)
    .sort((left, right) => left[0].localeCompare(right[0]));
  // Absent probes are inputs too: a file appearing where TypeScript looked changes resolution.
  const configInputs = evidence.configInputs
    .map((record) => [
      normalizeRelative(record.path),
      record.exists ? record.contentHash ?? "present" : "absent",
    ] as const)
    .sort((left, right) => left[0].localeCompare(right[0]));
  return {
    inputFileCount: files.length,
    configInputCount: configInputs.length,
    inputDigest: sha256(JSON.stringify({
      incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
      ignoreRuleFingerprint: evidence.ignoreRuleFingerprint,
      files,
      configInputs,
    })),
  };
}

function resolveInsideWorkspace(workspaceRoot: string, relativePath: string) {
  const root = path.resolve(workspaceRoot);
  const candidate = path.resolve(root, relativePath);
  if (!isPathInsideRoot(root, candidate)) {
    throw new Error(`Handoff path must stay inside workspace root: ${relativePath}`);
  }
  return candidate;
}

/**
 * Write the binding for a report that was just written. Returns the binding path, or undefined
 * when evidence is incomplete (the report then remains unverified rather than falsely fresh).
 */
export async function writeHandoffBinding(
  workspaceRoot: string,
  input: { handoffPath: string; reportBytes: Buffer; evidence: HandoffInputEvidence; scanPolicy?: ScanPolicy }
) {
  if (!input.evidence.complete) return undefined;
  const { inputDigest, inputFileCount, configInputCount } = computeInputDigest(input.evidence, input.handoffPath);
  const binding: HandoffBinding = {
    schemaVersion: HANDOFF_BINDING_SCHEMA_VERSION,
    handoffPath: normalizeRelative(input.handoffPath),
    reportSha256: sha256(input.reportBytes),
    reportBytes: input.reportBytes.length,
    incrementalToolVersion: GRAPH_INCREMENTAL_TOOL_VERSION,
    ignoreRuleFingerprint: input.evidence.ignoreRuleFingerprint,
    inputDigest,
    inputFileCount,
    configInputCount,
    materialScanPolicy: materialScanPolicyOf(input.scanPolicy ?? createDefaultScanPolicy()),
    boundAt: new Date().toISOString(),
  };
  const bindingPath = resolveInsideWorkspace(workspaceRoot, HANDOFF_BINDING_RELATIVE_PATH);
  await fs.mkdir(path.dirname(bindingPath), { recursive: true });
  await fs.writeFile(bindingPath, `${JSON.stringify(binding, null, 2)}\n`, "utf8");
  return bindingPath;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isPatternArray(value: unknown) {
  return Array.isArray(value) && value.every((entry) =>
    Boolean(entry) && typeof entry === "object" && typeof (entry as { pattern?: unknown }).pattern === "string");
}

function parseBinding(raw: string): HandoffBinding | "corrupt" | "unsupported" {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "corrupt";
  }
  if (!parsed || typeof parsed !== "object") return "corrupt";
  const candidate = parsed as Partial<HandoffBinding>;
  if (candidate.schemaVersion !== HANDOFF_BINDING_SCHEMA_VERSION) return "unsupported";
  const policy = candidate.materialScanPolicy as Partial<MaterialScanPolicy> | undefined;
  const valid = typeof candidate.handoffPath === "string"
    && typeof candidate.reportSha256 === "string"
    && typeof candidate.incrementalToolVersion === "string"
    && typeof candidate.ignoreRuleFingerprint === "string"
    && typeof candidate.inputDigest === "string"
    && typeof candidate.inputFileCount === "number"
    && typeof candidate.configInputCount === "number"
    && Boolean(policy)
    && isStringArray(policy?.ignoreSources)
    && isPatternArray(policy?.includes)
    && isPatternArray(policy?.excludes)
    && typeof policy?.includeNestedRepositories === "boolean";
  return valid ? (candidate as HandoffBinding) : "corrupt";
}

/**
 * Content-based handoff freshness. Missing/corrupt/legacy/mismatched/incomplete evidence is
 * reported as unverified (conservatively isStale: true), never as fresh.
 */
export async function evaluateHandoffContentFreshness(
  workspaceRoot: string,
  input: {
    graphGeneratedAt: string;
    handoffPath: string;
    readFingerprints?: typeof collectWorkspaceFileFingerprints;
  }
): Promise<GraphHandoffFreshnessResult> {
  const handoffPath = normalizeRelative(input.handoffPath);
  const result = (
    status: FreshnessStatus,
    detail: string,
    handoffUpdatedAt?: string
  ): GraphHandoffFreshnessResult => ({
    isStale: status !== "fresh",
    status,
    basis: "content",
    handoffPath,
    graphGeneratedAt: input.graphGeneratedAt,
    ...(handoffUpdatedAt ? { handoffUpdatedAt } : {}),
    detail,
  });

  const reportPath = resolveInsideWorkspace(workspaceRoot, handoffPath);
  let reportBytes: Buffer;
  let handoffUpdatedAt: string | undefined;
  try {
    const stat = await fs.stat(reportPath);
    if (!stat.isFile()) {
      return result("missing", `${handoffPath} is missing; export or run dogfood to refresh handoff context.`);
    }
    handoffUpdatedAt = stat.mtime.toISOString();
    reportBytes = await fs.readFile(reportPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return result("missing", `${handoffPath} is missing; export or run dogfood to refresh handoff context.`);
    }
    return result("unverified", `${handoffPath} could not be read; freshness is unverified.`, handoffUpdatedAt);
  }

  let rawBinding: string;
  try {
    rawBinding = await fs.readFile(resolveInsideWorkspace(workspaceRoot, HANDOFF_BINDING_RELATIVE_PATH), "utf8");
  } catch {
    return result(
      "unverified",
      `${handoffPath} has no content freshness binding (legacy report or written without one); re-run graph:export to certify it.`,
      handoffUpdatedAt
    );
  }
  const binding = parseBinding(rawBinding);
  if (binding === "corrupt") {
    return result("unverified", "Handoff freshness binding is unreadable or malformed; freshness is unverified.", handoffUpdatedAt);
  }
  if (binding === "unsupported") {
    return result("unverified", "Handoff freshness binding uses an unsupported schema; re-run graph:export to certify the report.", handoffUpdatedAt);
  }
  if (normalizeRelative(binding.handoffPath).toLowerCase() !== handoffPath.toLowerCase()) {
    return result("unverified", `Handoff freshness binding describes ${binding.handoffPath}, not ${handoffPath}.`, handoffUpdatedAt);
  }
  if (binding.reportSha256 !== sha256(reportBytes)) {
    return result("unverified", `${handoffPath} changed after its freshness binding was written; freshness is unverified.`, handoffUpdatedAt);
  }
  if (binding.incrementalToolVersion !== GRAPH_INCREMENTAL_TOOL_VERSION) {
    return result("stale", `${handoffPath} was produced by scanner/ignore version ${binding.incrementalToolVersion}; current is ${GRAPH_INCREMENTAL_TOOL_VERSION}.`, handoffUpdatedAt);
  }

  let evidence: HandoffInputEvidence;
  try {
    evidence = await (input.readFingerprints ?? collectWorkspaceFileFingerprints)(workspaceRoot, {
      scanPolicy: createDefaultScanPolicy(binding.materialScanPolicy),
    });
  } catch {
    return result("unverified", "Current workspace inputs could not be fingerprinted; freshness is unverified.", handoffUpdatedAt);
  }
  if (!evidence.complete) {
    return result(
      "unverified",
      `Current workspace inputs could not be fully covered (${evidence.unreadablePaths.length} unreadable, ${evidence.uncoveredInputs?.length ?? 0} configuration input(s) outside the workspace or scan policy); freshness is unverified.`,
      handoffUpdatedAt
    );
  }
  const current = computeInputDigest(evidence, handoffPath);
  if (current.inputDigest !== binding.inputDigest) {
    return result(
      "stale",
      `Source inputs changed since ${handoffPath} was written (bound ${binding.inputFileCount} file(s) + ${binding.configInputCount} config input(s), now ${current.inputFileCount} + ${current.configInputCount}); re-run graph:export.`,
      handoffUpdatedAt
    );
  }
  return result(
    "fresh",
    `${handoffPath} matches current source inputs (${current.inputFileCount} file(s), ${current.configInputCount} config input(s), content-verified).`,
    handoffUpdatedAt
  );
}
