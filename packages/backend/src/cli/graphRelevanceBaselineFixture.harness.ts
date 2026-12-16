/**
 * TEST-ONLY staged Roslyn relevance-baseline harness.
 * Production modules must never import this file.
 */
import crypto from "node:crypto";
import { spawn, execFileSync, type SpawnOptions } from "node:child_process";
import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isProxy as nodeIsProxy, isUint8Array as nodeIsUint8Array } from "node:util/types";
import type { GraphWorkflowStageId } from "@openagentgraph/shared";

function pickTypedArrayGetter(name: string): (this: unknown) => unknown {
  const proto = Object.getPrototypeOf(Uint8Array.prototype) as object;
  let d: PropertyDescriptor | undefined;
  try {
    d = Object.getOwnPropertyDescriptor(proto, name);
  } catch {
    d = undefined;
  }
  if (!d || typeof d.get !== "function") throw new Error(`missing typed-array intrinsic ${name}`);
  return d.get;
}
const getTypedArrayByteLength = pickTypedArrayGetter("byteLength") as (this: unknown) => number;

export const STAGED_ROOT_PREFIX = "oag-roslyn-baseline-";
export const NUGET_PACKAGE_ID_MAX = 128;
export const NUGET_VERSION_MAX = 32;
export const NUGET_PACKAGE_ID_RE = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export const NUGET_VERSION_RE = /^[0-9]+(\.[0-9]+){1,3}$/;

export const REPO_ROOT = path.resolve(__dirname, "../../../..");
export const ROSLYN_DIR = path.join(REPO_ROOT, "packages", "backend", "scanner-tools", "roslyn-helper");
export const ROSLYN_CSPROJ = path.join(ROSLYN_DIR, "RoslynHelper.csproj");
export const ROSLYN_PROGRAM = path.join(ROSLYN_DIR, "Program.cs");
export const CHILD_SCRIPT = path.join(__dirname, "graphRelevanceBaselineFixture.child.ts");
export const TSX_LOADER = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs");

export const MAX_STDOUT = 2_000_000;
export const MAX_STDERR = 256_000;
export const DEFAULT_CHILD_DEADLINE_MS = 60_000;
export const DEFAULT_CLOSE_DEADLINE_MS = 5_000;
export const RM_MAX_ATTEMPTS = 10;
export const RM_RETRY_BASE_MS = 50;
export const RM_RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EAGAIN"]);

export const CLOSED_STAGE_IDS: readonly GraphWorkflowStageId[] = [
  "workspace_detection",
  "fingerprint_cache_load",
  "file_collection",
  "structural_indexing",
  "typescript_semantic_analysis",
  "roslyn_preparation",
  "roslyn_analysis",
  "ecosystem_augmentation",
  "documentation_indexing",
  "community_construction",
  "static_artifact_rendering",
  "product_graph_handoff",
  "total",
];

const CLOSED_STAGE_SET = new Set<string>(CLOSED_STAGE_IDS);
const CHILD_KEYS = ["ok", "fixture", "stageIds", "totalMs", "baseline", "symbols", "paths"] as const;
const BASELINE_KEYS = ["version", "pathQuality", "queryMode", "pathQualityPassRate", "queryModePassRate"] as const;
const PATH_QUALITY_KEYS = ["from", "to", "passed", "metrics"] as const;
const METRICS_KEYS = ["endpointFidelityOk"] as const;
const QUERY_MODE_KEYS = ["passed"] as const;

const MAX_FIXTURE_CHARS = 256;
const MAX_VERSION_CHARS = 32;
const MAX_PATH_CHARS = 4096;
const MAX_STAGE_IDS = 32;
const MAX_ARRAY = 50_000;
const MAX_TOTAL_MS = 3_600_000;

const NET80_COMPAT = [
  "net8.0",
  "net7.0",
  "net6.0",
  "net5.0",
  "netcoreapp3.1",
  "netcoreapp3.0",
  "netstandard2.1",
  "netstandard2.0",
];

export type NodeIdentity = { dev: string; ino: string; kind: "directory" };

type PinnedFileIdentity = Readonly<{
  dev: string;
  ino: string;
  kind: "file";
  size: string;
}>;

type PinnedTreeEntry =
  | Readonly<{
      kind: "directory";
      relativePath: string;
      abs: string;
      real: string;
      identity: Readonly<NodeIdentity>;
    }>
  | Readonly<{
      kind: "file";
      relativePath: string;
      abs: string;
      real: string;
      identity: PinnedFileIdentity;
      sha256: string;
    }>;

type PinnedPackagePlan = Readonly<{
  packageIdentity: Readonly<PackageIdentity>;
  versionRoot: Readonly<PinnedRoot>;
  nuspecRelativePath: string;
  nupkgRelativePath: string;
  entries: readonly PinnedTreeEntry[];
}>;

type PinnedOfflinePlan = Readonly<{
  cachePin: Readonly<PinnedRoot>;
  stagedPin: Readonly<PinnedRoot>;
  packages: readonly PinnedPackagePlan[];
}>;

export type PackageIdentity = {
  id: string;
  version: string;
  relativePath: string;
};

export type StagedHarness = {
  readonly root: string;
  readonly identity: NodeIdentity;
  readonly candidateDll: string;
  readonly cliHome: string;
  readonly packages: string;
  readonly httpCache: string;
  readonly tmp: string;
  readonly logs: string;
  readonly nugetConfig: string;
  readonly localSource: string;
  readonly project: string;
  readonly childCloseConfirmed: boolean;
};

type RunTokenState = "pending" | "acquired" | "closed" | "retired";

type RunToken = {
  readonly id: number;
  state: RunTokenState;
};

type PrivateSession = {
  generation: number;
  root: string;
  identity: NodeIdentity;
  stagedPin: PinnedRoot | null;
  disposed: boolean;
  nextRunId: number;
  runs: Map<number, RunToken>;
};

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") return obj;
  if (Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key === "symbol") continue;
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (desc && desc.value !== null && typeof desc.value === "object") {
      deepFreeze(desc.value);
    }
  }
  return obj;
}

const SESSIONS = new WeakMap<object, PrivateSession>();
let nextGeneration = 1;

export type ChildBaseline = {
  ok: true;
  fixture: string;
  stageIds: GraphWorkflowStageId[];
  totalMs: number;
  baseline: {
    version: string;
    pathQuality: Array<{ from: string; to: string; passed: boolean; metrics: { endpointFidelityOk: boolean } }>;
    queryMode: Array<{ passed: boolean }>;
    pathQualityPassRate: number;
    queryModePassRate: number;
  };
  symbols: string[];
  paths: string[];
};

export class OrderedTransactionFailure extends Error {
  readonly issues: ReadonlyArray<unknown>;
  constructor(label: string, issues: ReadonlyArray<unknown>) {
    super(`${label}: ${issues.length} ordered transaction failures [primary, cleanup...]`);
    this.name = "OrderedTransactionFailure";
    this.issues = Object.freeze([...issues]);
  }
}

export class CloseUnconfirmedError extends Error {
  readonly code = "close_unconfirmed";
  constructor(message: string) {
    super(message);
    this.name = "CloseUnconfirmedError";
  }
}

export class CleanupAuthorityError extends Error {
  readonly code = "cleanup_authority_refused";
  constructor(message: string) {
    super(message);
    this.name = "CleanupAuthorityError";
  }
}

export type DiscoveryIo = {
  readFileSync?: (abs: string, encoding?: BufferEncoding) => string | Buffer;
  existsSync?: (abs: string) => boolean;
  lstatSync: typeof fs.lstatSync;
  realpathSync: (abs: string) => string;
  readdirSync?: (abs: string) => string[];
};

export type RemovalSeams = {
  rmSync?: (abs: string, opts: { recursive: boolean; force: boolean }) => void;
  existsSync?: (abs: string) => boolean;
  lstatSync?: typeof fs.lstatSync;
  sleep?: (ms: number) => void;
};

export type StagedHarnessSeams = RemovalSeams & {
  mkdtempSync?: (prefix: string) => string;
  tmpdir?: () => string;
  realpathSync?: (abs: string) => string;
  failAfterProvisionalIdentity?: () => void;
  failAfterAuthority?: () => void;
  mkdirSync?: typeof fs.mkdirSync;
  copyFileSync?: typeof fs.copyFileSync;
  writeFileSync?: typeof fs.writeFileSync;
  cpSync?: typeof fs.cpSync;
  execFileSync?: typeof execFileSync;
  prepareOffline?: (staged: StagedHarness) => void;
  nugetPackages?: string;
  readdirSync?: typeof fs.readdirSync;
  openSync?: typeof fs.openSync;
  readSync?: typeof fs.readSync;
  fstatSync?: typeof fs.fstatSync;
  closeSync?: typeof fs.closeSync;
  afterDiscoveryBeforeSeed?: () => void;
};

export type IsolatedChildSeams = {
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildLike;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  deadlineMs?: number;
  closeDeadlineMs?: number;
  stdoutCap?: number;
  stderrCap?: number;
  onPhysicalClose?: (event: { late: boolean; valid: boolean }) => void;
  onAcquired?: () => void;
};

export type ChildLike = {
  stdout?: EventEmitter | NodeJS.ReadableStream | null;
  stderr?: EventEmitter | NodeJS.ReadableStream | null;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export type IsolatedChildFacts = {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  signal: NodeJS.Signals | null;
  closed: boolean;
  timedOut: boolean;
  overflow: boolean;
  streamError: string | null;
  spawnError: unknown;
  terminateCount: number;
  contradiction: string | null;
  stdoutEof: boolean;
  stderrEof: boolean;
  acquired: boolean;
};

function isHostileProxy(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  try {
    return nodeIsProxy(value);
  } catch {
    return true;
  }
}

export function extractErrnoCode(e: unknown): string | null {
  if (e === null || (typeof e !== "object" && typeof e !== "function")) return null;
  if (isHostileProxy(e)) return null;
  let d: PropertyDescriptor | undefined;
  try {
    d = Object.getOwnPropertyDescriptor(e, "code");
  } catch {
    return null;
  }
  if (d && d.get === undefined && d.set === undefined && typeof d.value === "string") {
    return d.value;
  }
  return null;
}

export function formatChildFailure(e: unknown): string {
  try {
    if (e === null || e === undefined) return "failed";
    if (typeof e === "string") return e.slice(0, 2000);
    if (typeof e === "number" || typeof e === "boolean" || typeof e === "bigint") return `${e}`;
    if (typeof e !== "object" && typeof e !== "function") return "failed";
    if (isHostileProxy(e)) return "failed: proxy";
    const stack = ownDataString(e, "stack");
    const message = ownDataString(e, "message");
    return (stack ?? message ?? "failed").slice(0, 2000);
  } catch {
    return "failed";
  }
}

function ownDataString(obj: object, key: string): string | null {
  let d: PropertyDescriptor | undefined;
  try {
    d = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return null;
  }
  if (!d || d.get !== undefined || d.set !== undefined || typeof d.value !== "string") return null;
  return d.value;
}

export function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* bounded spin */
    }
  }
}

export function captureDirIdentity(abs: string, label: string, lstat = fs.lstatSync): NodeIdentity {
  const st = lstat(abs, { bigint: true });
  if (st.isSymbolicLink()) throw new Error(`${label}: symlink/reparse refused`);
  if (!st.isDirectory()) throw new Error(`${label}: not a directory`);
  return Object.freeze({ dev: st.dev.toString(10), ino: st.ino.toString(10), kind: "directory" as const });
}

export function assertDirIdentity(
  id: NodeIdentity,
  abs: string,
  label: string,
  lstat = fs.lstatSync
): void {
  let st: ReturnType<typeof fs.lstatSync>;
  try {
    st = lstat(abs, { bigint: true });
  } catch (e) {
    const code = extractErrnoCode(e);
    if (code === "ENOENT") throw new Error(`${label}: object at ${abs} is missing`);
    throw e;
  }
  if (st.isSymbolicLink()) throw new Error(`${label}: object at ${abs} is a symlink/reparse`);
  if (!st.isDirectory()) throw new Error(`${label}: object at ${abs} changed kind`);
  if (st.dev.toString(10) !== id.dev || st.ino.toString(10) !== id.ino) {
    throw new Error(`${label}: object at ${abs} was replaced`);
  }
}

function attr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}="([^"]*)"`, "i");
  const m = attrs.match(re);
  return m ? m[1] : null;
}

export function parseCsprojPackageReferences(xml: string): Array<{ id: string; version: string }> {
  const out: Array<{ id: string; version: string }> = [];
  const re = /<PackageReference\b([^>]*)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const id = attr(m[1] ?? "", "Include");
    const version = attr(m[1] ?? "", "Version");
    if (!id || !version) {
      throw new Error("unresolved package/range: PackageReference missing Include or Version");
    }
    out.push({ id: assertNugetPackageId(id, "PackageReference"), version });
  }
  if (out.length === 0) throw new Error("unresolved package/range: csproj listed zero PackageReference items");
  return out;
}

export function parseTargetFramework(xml: string): string {
  const m = xml.match(/<TargetFramework>\s*([^<]+?)\s*<\/TargetFramework>/i);
  if (!m || !m[1]) throw new Error("unresolved package/range: csproj missing TargetFramework");
  return normalizeTfm(m[1]);
}

export function exactVersionFromRange(range: string): string | null {
  const parsed = parseVersionSpec(range);
  return parsed ? parsed.version : null;
}

export function parseVersionSpec(range: string): { kind: "exact" | "min"; version: string } | null {
  const t = range.trim();
  if (NUGET_VERSION_RE.test(t) && t.length <= NUGET_VERSION_MAX) return { kind: "min", version: t };
  const exact = t.match(/^\[\s*([0-9]+(?:\.[0-9]+){1,3})\s*,\s*\1\s*\]$/);
  if (exact && exact[1] && exact[1].length <= NUGET_VERSION_MAX && NUGET_VERSION_RE.test(exact[1])) {
    return { kind: "exact", version: exact[1] };
  }
  return null;
}

export function compareNugetVersion(a: string, b: string): number {
  if (!NUGET_VERSION_RE.test(a) || !NUGET_VERSION_RE.test(b)) {
    throw new Error(`unresolved package/range: unsupported version comparison ${a} ${b}`);
  }
  const pa = a.split(".").map((p) => Number(p));
  const pb = b.split(".").map((p) => Number(p));
  for (let i = 0; i < 4; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export function assertNugetPackageId(id: string, label: string): string {
  if (typeof id !== "string" || id.length === 0 || id.length > NUGET_PACKAGE_ID_MAX) {
    throw new Error(`${label}: invalid package id`);
  }
  if (/[\\/:\x00-\x1f]/.test(id) || id.includes("..") || id.endsWith(".") || id.endsWith(" ") || id.startsWith(".")) {
    throw new Error(`${label}: invalid package id ${id}`);
  }
  if (!NUGET_PACKAGE_ID_RE.test(id)) throw new Error(`${label}: invalid package id ${id}`);
  return id;
}

export function assertPathInside(root: string, candidate: string, label: string): void {
  const rootN = path.resolve(root);
  const candN = path.resolve(candidate);
  const rel = path.relative(rootN, candN);
  if (rel === "") return;
  if (path.isAbsolute(rel) || rel.split(/[/\\]/).includes("..") || rel.startsWith("..")) {
    throw new Error(`${label}: path escaped authorized root`);
  }
}

export type PinnedRoot = {
  abs: string;
  real: string;
  identity: NodeIdentity;
};

function requireDiscoveryIo(io: DiscoveryIo, label: string): asserts io is DiscoveryIo & {
  lstatSync: typeof fs.lstatSync;
  realpathSync: (abs: string) => string;
} {
  if (typeof io.lstatSync !== "function") throw new Error(`${label}: cache/staged identity unavailable`);
  if (typeof io.realpathSync !== "function") throw new Error(`${label}: cache/staged realpath unavailable`);
}

export function pinDirectoryRoot(abs: string, label: string, io: DiscoveryIo): PinnedRoot {
  requireDiscoveryIo(io, label);
  const resolved = path.resolve(abs);
  const identity = captureDirIdentity(resolved, label, io.lstatSync);
  const real = path.resolve(io.realpathSync(resolved));
  assertPathInside(real, real, label);
  return deepFreeze({ abs: resolved, real, identity });
}

export function revalidatePinnedRoot(pin: PinnedRoot, label: string, io: DiscoveryIo): void {
  requireDiscoveryIo(io, label);
  assertDirIdentity(pin.identity, pin.abs, label, io.lstatSync);
  const st = io.lstatSync(pin.abs, { bigint: true });
  if (st.isSymbolicLink()) throw new Error(`${label}: symlink/reparse refused`);
  const real = path.resolve(io.realpathSync(pin.abs));
  if (real !== pin.real) throw new Error(`${label}: object at ${pin.abs} was replaced`);
}

function splitRelativeSegments(rel: string): string[] {
  if (rel === "") return [];
  return rel.split(/[/\\]/).filter((p) => p.length > 0);
}

/**
 * Walk every existing component from a pinned directory root to `target`.
 * Refuses symlink/junction/reparse at each hop and requires the canonical
 * realpath to remain inside the captured root. Remaining race: a hop can be
 * replaced between lstat/realpath and the subsequent read/copy; this harness
 * revalidates immediately before each I/O but does not hold a directory handle
 * across that gap.
 */
export function assertContainedNoReparse(
  pin: PinnedRoot,
  target: string,
  label: string,
  io: DiscoveryIo,
  opts: { mustExist?: boolean } = {}
): void {
  requireDiscoveryIo(io, label);
  revalidatePinnedRoot(pin, label, io);
  const resolved = path.resolve(target);
  assertPathInside(pin.abs, resolved, label);
  const rel = path.relative(pin.abs, resolved);
  let cur = pin.abs;
  for (const part of splitRelativeSegments(rel)) {
    cur = path.join(cur, part);
    let st: ReturnType<typeof fs.lstatSync>;
    try {
      st = io.lstatSync(cur, { bigint: true });
    } catch (e) {
      if (!opts.mustExist && extractErrnoCode(e) === "ENOENT") break;
      throw e;
    }
    if (st.isSymbolicLink()) throw new Error(`${label}: symlink/reparse refused`);
  }
  if (opts.mustExist !== false) {
    let exists = false;
    try {
      io.lstatSync(resolved, { bigint: true });
      exists = true;
    } catch (e) {
      if (extractErrnoCode(e) === "ENOENT") exists = false;
      else throw e;
    }
    if (exists) {
      const real = path.resolve(io.realpathSync(resolved));
      assertPathInside(pin.real, real, `${label} canonical`);
    }
  }
  revalidatePinnedRoot(pin, label, io);
}

export function normalizeTfm(raw: string): string {
  const s = raw.trim();
  const ns = s.match(/^\.NETStandard(\d+)\.(\d+)$/i);
  if (ns) return `netstandard${ns[1]}.${ns[2]}`;
  const nsv = s.match(/^\.NETStandard,Version=v(.+)$/i);
  if (nsv) return `netstandard${nsv[1]}`;
  const nca = s.match(/^\.NETCoreApp,Version=v(.+)$/i);
  if (nca) {
    const v = nca[1]!;
    const major = Number(v.split(".")[0]);
    return Number.isFinite(major) && major >= 5 ? `net${v}` : `netcoreapp${v}`;
  }
  const nf = s.match(/^\.NETFramework\d/i);
  if (nf) return s.toLowerCase();
  return s.toLowerCase();
}

type NuspecGroup = { tfm: string; deps: Array<{ id: string; version: string }> };

export function parseNuspecDependencyGroups(xml: string): NuspecGroup[] {
  const groups: NuspecGroup[] = [];
  const emptyRe = /<group\b([^>]*)\/>/gi;
  let m: RegExpExecArray | null;
  while ((m = emptyRe.exec(xml)) !== null) {
    const tfm = attr(m[1] ?? "", "targetFramework") ?? "";
    groups.push({ tfm: normalizeTfm(tfm), deps: [] });
  }
  const bodyRe = /<group\b([^>]*)>([\s\S]*?)<\/group>/gi;
  while ((m = bodyRe.exec(xml)) !== null) {
    const tfm = attr(m[1] ?? "", "targetFramework") ?? "";
    groups.push({ tfm: normalizeTfm(tfm), deps: parseDependencyTags(m[2] ?? "") });
  }
  if (groups.length === 0) {
    const depsBlock = xml.match(/<dependencies>([\s\S]*?)<\/dependencies>/i);
    if (depsBlock) {
      groups.push({ tfm: "netstandard2.0", deps: parseDependencyTags(depsBlock[1] ?? "") });
    }
  }
  return groups;
}

function parseDependencyTags(body: string): Array<{ id: string; version: string }> {
  const deps: Array<{ id: string; version: string }> = [];
  const re = /<dependency\b([^>]*)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const id = attr(m[1] ?? "", "id");
    const version = attr(m[1] ?? "", "version");
    if (!id || !version) throw new Error(`unresolved package/range: dependency missing id or version`);
    deps.push({ id: assertNugetPackageId(id, "nuspec dependency"), version });
  }
  return deps;
}

export function selectCompatibleGroup(groups: NuspecGroup[], tfm: string): NuspecGroup | null {
  const want = normalizeTfm(tfm);
  const rank = NET80_COMPAT;
  if (want !== "net8.0" && !rank.includes(want)) {
    const exact = groups.find((g) => g.tfm === want);
    return exact ?? null;
  }
  for (const candidate of rank) {
    const found = groups.find((g) => g.tfm === candidate);
    if (found) return found;
  }
  return null;
}

function packagePaths(cacheRoot: string, id: string, version: string): { dir: string; nuspec: string; nupkg: string; relativePath: string } {
  const relativePath = `${id.toLowerCase()}/${version}`;
  const dir = path.join(cacheRoot, id.toLowerCase(), version);
  return {
    dir,
    relativePath,
    nuspec: path.join(dir, `${id.toLowerCase()}.nuspec`),
    nupkg: path.join(dir, `${id.toLowerCase()}.${version}.nupkg`),
  };
}

type VersionConstraint = { id: string; kind: "exact" | "min"; version: string };

function readNuspecIdentity(xml: string): { id: string; version: string } {
  const id = xml.match(/<id>\s*([^<]+?)\s*<\/id>/i)?.[1];
  const version = xml.match(/<version>\s*([^<]+?)\s*<\/version>/i)?.[1];
  if (!id || !version) throw new Error("unresolved package/range: nuspec missing id or version");
  return { id: assertNugetPackageId(id.trim(), "nuspec"), version: version.trim() };
}

type StagedTransactionOps = Readonly<{
  lstatSync: typeof fs.lstatSync;
  realpathSync: (abs: string) => string;
  openSync: typeof fs.openSync;
  fstatSync: typeof fs.fstatSync;
  readSync: typeof fs.readSync;
  closeSync: typeof fs.closeSync;
  readdirSync: typeof fs.readdirSync;
  mkdirSync: typeof fs.mkdirSync;
  copyFileSync: typeof fs.copyFileSync;
  writeFileSync: typeof fs.writeFileSync;
  rmSync: (abs: string, opts: { recursive: boolean; force: boolean }) => void;
  existsSync: (abs: string) => boolean;
  execFileSync: typeof execFileSync;
  sleep: (ms: number) => void;
  tmpdir: () => string;
  mkdtempSync: (prefix: string) => string;
  afterDiscoveryBeforeSeed?: () => void;
  failAfterProvisionalIdentity?: () => void;
  failAfterAuthority?: () => void;
  nugetPackages?: string;
  prepareOffline?: (staged: StagedHarness) => void;
}>;

const ALLOWED_SEAMS_KEYS = new Set([
  "rmSync",
  "existsSync",
  "lstatSync",
  "sleep",
  "mkdtempSync",
  "tmpdir",
  "realpathSync",
  "failAfterProvisionalIdentity",
  "failAfterAuthority",
  "mkdirSync",
  "copyFileSync",
  "writeFileSync",
  "cpSync",
  "execFileSync",
  "prepareOffline",
  "nugetPackages",
  "readdirSync",
  "openSync",
  "readSync",
  "fstatSync",
  "closeSync",
  "afterDiscoveryBeforeSeed",
]);

function captureStagedTransactionOps(rawSeams: unknown): StagedTransactionOps {
  if (isHostileProxy(rawSeams)) throw new Error("staged harness seams: proxy refused");
  if (rawSeams !== undefined && rawSeams !== null) {
    if (typeof rawSeams !== "object" || Array.isArray(rawSeams)) {
      throw new Error("staged harness seams: must be a plain object");
    }
    const proto = Object.getPrototypeOf(rawSeams);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("staged harness seams: must be a plain object");
    }
    const keys = Reflect.ownKeys(rawSeams);
    for (const key of keys) {
      if (typeof key === "symbol") throw new Error("staged harness seams: symbol key refused");
      if (!ALLOWED_SEAMS_KEYS.has(key)) throw new Error(`staged harness seams: unknown key ${key}`);
      const desc = Object.getOwnPropertyDescriptor(rawSeams, key);
      if (!desc) throw new Error(`staged harness seams: missing descriptor for ${key}`);
      if (desc.get !== undefined || desc.set !== undefined) {
        throw new Error(`staged harness seams: accessor property ${key} refused`);
      }
      const val = desc.value;
      if (val === undefined || val === null) continue;
      if (key === "nugetPackages") {
        if (typeof val !== "string") throw new Error(`staged harness seams: ${key} must be a string`);
      } else {
        if (typeof val !== "function") throw new Error(`staged harness seams: ${key} must be a function`);
      }
    }
  }

  const s = (rawSeams ?? {}) as StagedHarnessSeams;
  return Object.freeze({
    lstatSync: s.lstatSync ?? fs.lstatSync,
    realpathSync: s.realpathSync ?? ((abs: string) => fs.realpathSync(abs)),
    openSync: s.openSync ?? fs.openSync,
    fstatSync: s.fstatSync ?? fs.fstatSync,
    readSync: s.readSync ?? fs.readSync,
    closeSync: s.closeSync ?? fs.closeSync,
    readdirSync: s.readdirSync ?? fs.readdirSync,
    mkdirSync: s.mkdirSync ?? fs.mkdirSync,
    copyFileSync: s.copyFileSync ?? fs.copyFileSync,
    writeFileSync: s.writeFileSync ?? fs.writeFileSync,
    rmSync: s.rmSync ?? ((abs: string, opts: { recursive: boolean; force: boolean }) => fs.rmSync(abs, opts)),
    existsSync: s.existsSync ?? ((abs: string) => fs.existsSync(abs)),
    execFileSync: s.execFileSync ?? execFileSync,
    sleep: s.sleep ?? sleepSync,
    tmpdir: s.tmpdir ?? os.tmpdir,
    mkdtempSync: s.mkdtempSync ?? ((prefix: string) => fs.mkdtempSync(prefix)),
    afterDiscoveryBeforeSeed: s.afterDiscoveryBeforeSeed,
    failAfterProvisionalIdentity: s.failAfterProvisionalIdentity,
    failAfterAuthority: s.failAfterAuthority,
    nugetPackages: s.nugetPackages,
    prepareOffline: s.prepareOffline,
  });
}

const MAX_PACKAGE_FILE_BYTES = 64 * 1024 * 1024;

type StableReadResult = {
  readonly buf: Buffer;
  readonly hash: string;
  readonly identity: PinnedFileIdentity;
  readonly real: string;
};

function stableReadFile(
  pin: PinnedRoot,
  filePath: string,
  label: string,
  ops: {
    openSync: typeof fs.openSync;
    fstatSync: typeof fs.fstatSync;
    readSync: typeof fs.readSync;
    closeSync: typeof fs.closeSync;
    lstatSync: typeof fs.lstatSync;
    realpathSync: (abs: string) => string;
  },
  expectedIdentity?: PinnedFileIdentity,
  expectedHash?: string,
  expectedReal?: string,
  postReadRevalidate?: () => void
): StableReadResult {
  assertContainedNoReparse(pin, filePath, label, ops);
  revalidatePinnedRoot(pin, `${label} root`, ops);

  let fd: number | undefined;
  let primaryErr: unknown;
  try {
    fd = ops.openSync(filePath, "r");
    const stBefore = ops.fstatSync(fd, { bigint: true });
    if (stBefore.isSymbolicLink()) throw new Error(`${label}: symlink/reparse refused`);
    if (!stBefore.isFile()) throw new Error(`${label}: not a regular file`);
    const sizeBig = stBefore.size;
    const sizeNum = Number(sizeBig);
    if (!Number.isSafeInteger(sizeNum) || sizeNum < 0 || sizeNum > MAX_PACKAGE_FILE_BYTES) {
      throw new Error(`${label}: size ${sizeBig} exceeds safety bound`);
    }
    const devStr = stBefore.dev.toString(10);
    const inoStr = stBefore.ino.toString(10);
    const sizeStr = sizeBig.toString(10);

    if (expectedIdentity) {
      if (expectedIdentity.dev !== devStr || expectedIdentity.ino !== inoStr) {
        throw new Error(`${label}: object was replaced`);
      }
      if (expectedIdentity.size !== sizeStr) {
        throw new Error(`${label}: object size changed`);
      }
    }

    const buf = Buffer.alloc(sizeNum);
    let totalRead = 0;
    while (totalRead < sizeNum) {
      const chunk = ops.readSync(fd, buf, totalRead, sizeNum - totalRead, totalRead);
      if (chunk <= 0) {
        throw new Error(`${label}: unexpected early EOF (${totalRead}/${sizeNum})`);
      }
      totalRead += chunk;
    }

    // Check one-byte EOF (must be 0)
    const eofBuf = Buffer.alloc(1);
    const eofRead = ops.readSync(fd, eofBuf, 0, 1, totalRead);
    if (eofRead > 0) {
      throw new Error(`${label}: extra byte after expected size (growth detected)`);
    }

    const stAfter = ops.fstatSync(fd, { bigint: true });
    if (stAfter.isSymbolicLink()) throw new Error(`${label}: post-read symlink/reparse refused`);
    if (!stAfter.isFile()) throw new Error(`${label}: post-read not a regular file`);
    if (
      stAfter.dev.toString(10) !== devStr ||
      stAfter.ino.toString(10) !== inoStr ||
      stAfter.size.toString(10) !== sizeStr
    ) {
      throw new Error(`${label}: object replaced/mutated during read`);
    }

    if (postReadRevalidate) {
      postReadRevalidate();
    }

    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    if (expectedHash !== undefined && hash !== expectedHash) {
      throw new Error(`${label}: hash mismatch`);
    }

    const real = path.resolve(ops.realpathSync(filePath));
    assertPathInside(pin.real, real, `${label} realpath`);
    if (expectedReal !== undefined && real !== expectedReal) {
      throw new Error(`${label}: canonical realpath changed`);
    }

    const identity: PinnedFileIdentity = Object.freeze({
      dev: devStr,
      ino: inoStr,
      kind: "file" as const,
      size: sizeStr,
    });

    return Object.freeze({
      buf,
      hash,
      identity,
      real,
    });
  } catch (e) {
    primaryErr = e;
    throw e;
  } finally {
    if (fd !== undefined) {
      try {
        ops.closeSync(fd);
      } catch (closeErr) {
        if (primaryErr !== undefined) {
          throw new OrderedTransactionFailure(`close failed for ${filePath}`, [primaryErr, closeErr]);
        }
        throw closeErr;
      }
    }
  }
}

function buildPackageTreeManifest(
  cachePin: PinnedRoot,
  versionPin: PinnedRoot,
  ops: StagedTransactionOps
): readonly PinnedTreeEntry[] {
  const entries: PinnedTreeEntry[] = [];

  function walk(currentDir: string): void {
    assertContainedNoReparse(cachePin, currentDir, "manifest dir", ops);
    assertContainedNoReparse(versionPin, currentDir, "manifest version dir", ops);
    revalidatePinnedRoot(cachePin, "nuget cache root", ops);
    revalidatePinnedRoot(versionPin, "package version root", ops);

    const names = ops.readdirSync(currentDir);
    const sortedNames = [...names].sort();
    for (const name of sortedNames) {
      if (name === "." || name === ".." || name.includes("\0")) {
        throw new Error("manifest: invalid directory entry name");
      }
      const itemPath = path.join(currentDir, name);
      assertContainedNoReparse(cachePin, itemPath, "manifest entry", ops);
      assertContainedNoReparse(versionPin, itemPath, "manifest version entry", ops);
      const st = ops.lstatSync(itemPath, { bigint: true });
      if (st.isSymbolicLink()) throw new Error(`manifest entry ${itemPath}: symlink/reparse refused`);
      const rel = path.relative(versionPin.abs, itemPath).replace(/\\/g, "/");

      if (st.isDirectory()) {
        const real = path.resolve(ops.realpathSync(itemPath));
        assertPathInside(versionPin.real, real, "manifest dir realpath");
        const dirId: NodeIdentity = Object.freeze({
          dev: st.dev.toString(10),
          ino: st.ino.toString(10),
          kind: "directory" as const,
        });
        entries.push(
          Object.freeze({
            kind: "directory" as const,
            relativePath: rel,
            abs: itemPath,
            real,
            identity: dirId,
          })
        );
        walk(itemPath);
      } else if (st.isFile()) {
        const fileRes = stableReadFile(versionPin, itemPath, "manifest file", ops);
        entries.push(
          Object.freeze({
            kind: "file" as const,
            relativePath: rel,
            abs: itemPath,
            real: fileRes.real,
            identity: fileRes.identity,
            sha256: fileRes.hash,
          })
        );
      } else {
        throw new Error(`manifest entry ${itemPath}: unsupported file kind`);
      }
    }
  }

  walk(versionPin.abs);

  entries.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  return deepFreeze(entries);
}

function loadSelectedPackagePure(
  pin: PinnedRoot,
  pkg: { id: string; version: string },
  tfm: string,
  io: DiscoveryIo
): Array<{ id: string; version: string }> {
  assertNugetPackageId(pkg.id, "package");
  if (!NUGET_VERSION_RE.test(pkg.version)) throw new Error(`unresolved package/range ${pkg.id} ${pkg.version}`);
  const paths = packagePaths(pin.abs, pkg.id, pkg.version);
  assertContainedNoReparse(pin, paths.dir, `cache ${pkg.id}`, io);
  assertContainedNoReparse(pin, paths.nuspec, `cache nuspec ${pkg.id}`, io);
  assertContainedNoReparse(pin, paths.nupkg, `cache nupkg ${pkg.id}`, io);
  revalidatePinnedRoot(pin, "nuget cache root", io);
  if (!(io.existsSync ?? fs.existsSync)(paths.nuspec)) throw new Error(`unresolved package ${pkg.id} ${pkg.version}`);
  if (!(io.existsSync ?? fs.existsSync)(paths.nupkg)) throw new Error(`unresolved package archive ${pkg.id} ${pkg.version}`);
  revalidatePinnedRoot(pin, "nuget cache root", io);
  const nuspec = String((io.readFileSync ?? fs.readFileSync)(paths.nuspec, "utf8"));
  const meta = readNuspecIdentity(nuspec);
  if (meta.id.toLowerCase() !== pkg.id.toLowerCase() || meta.version !== pkg.version) {
    throw new Error(`unresolved package/range ${pkg.id} ${pkg.version} (nuspec identity mismatch)`);
  }
  const groups = parseNuspecDependencyGroups(nuspec);
  if (groups.length === 0) return [];
  const group = selectCompatibleGroup(groups, tfm);
  if (!group) throw new Error(`unresolved package/range ${pkg.id} ${pkg.version} (no ${tfm} group)`);
  return group.deps;
}

export function discoverOfflinePackageClosure(
  csprojPath: string,
  cacheRoot: string,
  io: DiscoveryIo = fs
): PackageIdentity[] {
  requireDiscoveryIo(io, "nuget cache root");
  const pin = pinDirectoryRoot(cacheRoot, "nuget cache root", io);
  const csproj = String((io.readFileSync ?? fs.readFileSync)(csprojPath, "utf8"));
  const tfm = parseTargetFramework(csproj);
  const constraints = new Map<string, VersionConstraint>();
  const consider = (id: string, spec: string): boolean => {
    const parsed = parseVersionSpec(spec);
    if (!parsed) throw new Error(`unresolved package/range ${id} ${spec}`);
    const safeId = assertNugetPackageId(id, "package");
    const key = safeId.toLowerCase();
    const cur = constraints.get(key);
    if (!cur) {
      constraints.set(key, { id: safeId, kind: parsed.kind, version: parsed.version });
      return true;
    }
    if (cur.kind === "exact" && parsed.kind === "exact") {
      if (cur.version !== parsed.version) {
        throw new Error(`unresolved package/range ${safeId}: conflicting exact versions ${cur.version} and ${parsed.version}`);
      }
      return false;
    }
    if (cur.kind === "exact" && parsed.kind === "min") {
      if (compareNugetVersion(cur.version, parsed.version) < 0) {
        throw new Error(`unresolved package/range ${safeId}: exact ${cur.version} below minimum ${parsed.version}`);
      }
      return false;
    }
    if (cur.kind === "min" && parsed.kind === "exact") {
      if (compareNugetVersion(parsed.version, cur.version) < 0) {
        throw new Error(`unresolved package/range ${safeId}: exact ${parsed.version} below minimum ${cur.version}`);
      }
      constraints.set(key, { id: safeId, kind: "exact", version: parsed.version });
      return true;
    }
    if (compareNugetVersion(parsed.version, cur.version) > 0) {
      constraints.set(key, { id: safeId, kind: "min", version: parsed.version });
      return true;
    }
    return false;
  };
  const directs = parseCsprojPackageReferences(csproj);
  for (const ref of directs) consider(ref.id, ref.version);
  let changed = true;
  let guard = 0;
  while (changed) {
    changed = false;
    guard += 1;
    if (guard > 256) throw new Error("unresolved package/range: closure did not converge");
    for (const pkg of [...constraints.values()]) {
      for (const dep of loadSelectedPackagePure(pin, pkg, tfm, io)) {
        if (consider(dep.id, dep.version)) changed = true;
      }
    }
  }
  const selected = new Map<string, { id: string; version: string }>();
  for (const c of constraints.values()) selected.set(c.id.toLowerCase(), { id: c.id, version: c.version });
  const reachable = new Map<string, { id: string; version: string }>();
  const queue = directs.map((ref) => {
    const sel = selected.get(ref.id.toLowerCase());
    if (!sel) throw new Error(`unresolved package ${ref.id}`);
    return sel;
  });
  const seen = new Set<string>();
  while (queue.length > 0) {
    const pkg = queue.shift()!;
    const key = pkg.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    reachable.set(key, pkg);
    for (const dep of loadSelectedPackagePure(pin, pkg, tfm, io)) {
      const sel = selected.get(dep.id.toLowerCase());
      if (!sel) throw new Error(`unresolved package ${dep.id}`);
      queue.push(sel);
    }
  }
  return [...reachable.values()]
    .map((pkg) => ({
      id: pkg.id,
      version: pkg.version,
      relativePath: `${pkg.id.toLowerCase()}/${pkg.version}`,
    }))
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}

function buildPinnedStagingPlan(
  csprojPath: string,
  cachePin: PinnedRoot,
  stagedPin: PinnedRoot,
  ops: StagedTransactionOps
): PinnedOfflinePlan {
  revalidatePinnedRoot(cachePin, "nuget cache root", ops);
  revalidatePinnedRoot(stagedPin, "staged root", ops);

  const csprojRead = stableReadFile(stagedPin, csprojPath, "staged csproj", ops);
  const csproj = csprojRead.buf.toString("utf8");
  const tfm = parseTargetFramework(csproj);
  const constraints = new Map<string, VersionConstraint>();

  // Map keyed by pkg relative path with versionPin pinned during constraint solving
  const observedPackages = new Map<
    string,
    {
      versionPin: PinnedRoot;
      nuspecObservation: { identity: PinnedFileIdentity; real: string; sha256: string };
      deps: Array<{ id: string; version: string }>;
    }
  >();

  const observeOrRevalidatePackage = (
    pkg: { id: string; version: string }
  ): Array<{ id: string; version: string }> => {
    assertNugetPackageId(pkg.id, "package");
    if (!NUGET_VERSION_RE.test(pkg.version)) throw new Error(`unresolved package/range ${pkg.id} ${pkg.version}`);
    const key = `${pkg.id.toLowerCase()}/${pkg.version}`;
    const paths = packagePaths(cachePin.abs, pkg.id, pkg.version);

    const existing = observedPackages.get(key);
    if (!existing) {
      // Pin version directory immediately on first observation during solving
      assertContainedNoReparse(cachePin, paths.dir, `package ${pkg.id} version dir`, ops);
      const versionPin = pinDirectoryRoot(paths.dir, `package ${pkg.id} version root`, {
        lstatSync: ops.lstatSync,
        realpathSync: ops.realpathSync,
      } as DiscoveryIo);

      assertContainedNoReparse(versionPin, paths.nuspec, `cache nuspec ${pkg.id}`, ops);
      assertContainedNoReparse(versionPin, paths.nupkg, `cache nupkg ${pkg.id}`, ops);
      revalidatePinnedRoot(cachePin, "nuget cache root", ops);
      revalidatePinnedRoot(versionPin, "package version root", ops);

      if (!ops.existsSync(paths.nuspec)) throw new Error(`unresolved package ${pkg.id} ${pkg.version}`);
      if (!ops.existsSync(paths.nupkg)) throw new Error(`unresolved package archive ${pkg.id} ${pkg.version}`);

      const nuspecRead = stableReadFile(versionPin, paths.nuspec, `cache nuspec ${pkg.id}`, ops);
      const nuspec = nuspecRead.buf.toString("utf8");
      const meta = readNuspecIdentity(nuspec);
      if (meta.id.toLowerCase() !== pkg.id.toLowerCase() || meta.version !== pkg.version) {
        throw new Error(`unresolved package/range ${pkg.id} ${pkg.version} (nuspec identity mismatch)`);
      }
      const groups = parseNuspecDependencyGroups(nuspec);
      const group = groups.length === 0 ? { tfm, deps: [] } : selectCompatibleGroup(groups, tfm);
      if (!group) throw new Error(`unresolved package/range ${pkg.id} ${pkg.version} (no ${tfm} group)`);

      observedPackages.set(key, {
        versionPin,
        nuspecObservation: {
          identity: nuspecRead.identity,
          real: nuspecRead.real,
          sha256: nuspecRead.hash,
        },
        deps: group.deps,
      });
      return group.deps;
    } else {
      revalidatePinnedRoot(cachePin, "nuget cache root", ops);
      revalidatePinnedRoot(existing.versionPin, "package version root", ops);
      assertContainedNoReparse(existing.versionPin, paths.nuspec, `cache nuspec ${pkg.id}`, ops);
      assertContainedNoReparse(existing.versionPin, paths.nupkg, `cache nupkg ${pkg.id}`, ops);
      const nuspecRead = stableReadFile(
        existing.versionPin,
        paths.nuspec,
        `cache nuspec ${pkg.id}`,
        ops,
        existing.nuspecObservation.identity,
        existing.nuspecObservation.sha256,
        existing.nuspecObservation.real
      );
      return existing.deps;
    }
  };

  const consider = (id: string, spec: string): boolean => {
    const parsed = parseVersionSpec(spec);
    if (!parsed) throw new Error(`unresolved package/range ${id} ${spec}`);
    const safeId = assertNugetPackageId(id, "package");
    const key = safeId.toLowerCase();
    const cur = constraints.get(key);
    if (!cur) {
      constraints.set(key, { id: safeId, kind: parsed.kind, version: parsed.version });
      return true;
    }
    if (cur.kind === "exact" && parsed.kind === "exact") {
      if (cur.version !== parsed.version) {
        throw new Error(`unresolved package/range ${safeId}: conflicting exact versions ${cur.version} and ${parsed.version}`);
      }
      return false;
    }
    if (cur.kind === "exact" && parsed.kind === "min") {
      if (compareNugetVersion(cur.version, parsed.version) < 0) {
        throw new Error(`unresolved package/range ${safeId}: exact ${cur.version} below minimum ${parsed.version}`);
      }
      return false;
    }
    if (cur.kind === "min" && parsed.kind === "exact") {
      if (compareNugetVersion(parsed.version, cur.version) < 0) {
        throw new Error(`unresolved package/range ${safeId}: exact ${parsed.version} below minimum ${cur.version}`);
      }
      constraints.set(key, { id: safeId, kind: "exact", version: parsed.version });
      return true;
    }
    if (compareNugetVersion(parsed.version, cur.version) > 0) {
      constraints.set(key, { id: safeId, kind: "min", version: parsed.version });
      return true;
    }
    return false;
  };

  const directs = parseCsprojPackageReferences(csproj);
  for (const ref of directs) consider(ref.id, ref.version);

  let changed = true;
  let guard = 0;
  while (changed) {
    changed = false;
    guard += 1;
    if (guard > 256) throw new Error("unresolved package/range: closure did not converge");
    for (const pkg of [...constraints.values()]) {
      const deps = observeOrRevalidatePackage(pkg);
      for (const dep of deps) {
        if (consider(dep.id, dep.version)) changed = true;
      }
    }
  }

  const selected = new Map<string, { id: string; version: string }>();
  for (const c of constraints.values()) selected.set(c.id.toLowerCase(), { id: c.id, version: c.version });

  const reachable = new Map<string, { id: string; version: string }>();
  const queue = directs.map((ref) => {
    const sel = selected.get(ref.id.toLowerCase());
    if (!sel) throw new Error(`unresolved package ${ref.id}`);
    return sel;
  });
  const seen = new Set<string>();
  while (queue.length > 0) {
    const pkg = queue.shift()!;
    const key = pkg.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    reachable.set(key, pkg);
    const deps = observeOrRevalidatePackage(pkg);
    for (const dep of deps) {
      const sel = selected.get(dep.id.toLowerCase());
      if (!sel) throw new Error(`unresolved package ${dep.id}`);
      queue.push(sel);
    }
  }

  const packagePlans: PinnedPackagePlan[] = [];
  for (const pkg of reachable.values()) {
    const relPath = `${pkg.id.toLowerCase()}/${pkg.version}`;
    const observed = observedPackages.get(relPath);
    if (!observed) throw new Error(`package ${pkg.id} ${pkg.version}: missing solving observation`);

    // Reuse the exact version pin captured during solving
    const versionPin = observed.versionPin;
    revalidatePinnedRoot(cachePin, "nuget cache root", ops);
    revalidatePinnedRoot(versionPin, "package version root", ops);

    const entries = buildPackageTreeManifest(cachePin, versionPin, ops);

    const nuspecName = `${pkg.id.toLowerCase()}.nuspec`;
    const nupkgName = `${pkg.id.toLowerCase()}.${pkg.version}.nupkg`;

    const nuspecEntry = entries.find((e) => e.kind === "file" && e.relativePath === nuspecName);
    if (!nuspecEntry || nuspecEntry.kind !== "file") {
      throw new Error(`package ${pkg.id} ${pkg.version}: nuspec missing from manifest`);
    }

    // Verify all 6 observation dimensions match exactly: dev, ino, kind, size, canonical realpath, sha256
    if (
      nuspecEntry.identity.dev !== observed.nuspecObservation.identity.dev ||
      nuspecEntry.identity.ino !== observed.nuspecObservation.identity.ino ||
      nuspecEntry.identity.size !== observed.nuspecObservation.identity.size ||
      nuspecEntry.real !== observed.nuspecObservation.real ||
      nuspecEntry.sha256 !== observed.nuspecObservation.sha256
    ) {
      throw new Error(`package ${pkg.id} ${pkg.version}: nuspec manifest identity differs from solving observation`);
    }

    const nupkgEntry = entries.find((e) => e.kind === "file" && e.relativePath === nupkgName);
    if (!nupkgEntry || nupkgEntry.kind !== "file") {
      throw new Error(`package ${pkg.id} ${pkg.version}: nupkg missing from manifest`);
    }

    packagePlans.push(
      deepFreeze({
        packageIdentity: {
          id: pkg.id,
          version: pkg.version,
          relativePath: relPath,
        },
        versionRoot: versionPin,
        nuspecRelativePath: nuspecName,
        nupkgRelativePath: nupkgName,
        entries,
      })
    );
  }

  packagePlans.sort((a, b) =>
    a.packageIdentity.relativePath < b.packageIdentity.relativePath
      ? -1
      : a.packageIdentity.relativePath > b.packageIdentity.relativePath
      ? 1
      : 0
  );

  return deepFreeze({
    cachePin,
    stagedPin,
    packages: packagePlans,
  });
}

function seedOfflinePackagesWithPlan(
  staged: StagedHarness,
  session: PrivateSession,
  plan: PinnedOfflinePlan,
  ops: StagedTransactionOps
): void {
  if (!session.stagedPin) throw new Error("seed: staged session pin not installed");
  revalidatePinnedRoot(plan.cachePin, "nuget cache root", ops);
  revalidatePinnedRoot(plan.stagedPin, "staged root", ops);
  revalidatePinnedRoot(session.stagedPin, "staged root", ops);

  if (session.stagedPin.abs !== plan.stagedPin.abs || session.stagedPin.real !== plan.stagedPin.real) {
    throw new Error("seed: staged session pin does not match plan staged pin");
  }
  assertDirIdentity(session.identity, plan.stagedPin.abs, "seed staged root", ops.lstatSync);

  for (const pkg of plan.packages) {
    assertNugetPackageId(pkg.packageIdentity.id, "seed");
    revalidatePinnedRoot(plan.cachePin, "nuget cache root", ops);
    revalidatePinnedRoot(session.stagedPin, "staged root", ops);
    revalidatePinnedRoot(pkg.versionRoot, "package version root", ops);

    // Build map of manifested directories for ancestor revalidation
    const manifestDirs = new Map<string, PinnedTreeEntry & { kind: "directory" }>();
    for (const e of pkg.entries) {
      if (e.kind === "directory") manifestDirs.set(e.relativePath, e);
    }

    const revalidateAncestryAndPins = (entryRelPath: string) => {
      revalidatePinnedRoot(plan.cachePin, "nuget cache root", ops);
      revalidatePinnedRoot(pkg.versionRoot, "package version root", ops);
      assertDirIdentity(session.identity, session.stagedPin!.abs, "seed staged root", ops.lstatSync);
      const segments = splitRelativeSegments(entryRelPath);
      let curRel = "";
      for (let i = 0; i < segments.length - 1; i++) {
        curRel = curRel ? `${curRel}/${segments[i]}` : segments[i]!;
        const expectedDir = manifestDirs.get(curRel);
        if (expectedDir) {
          assertDirIdentity(expectedDir.identity, expectedDir.abs, `source dir ${curRel}`, ops.lstatSync);
          const st = ops.lstatSync(expectedDir.abs, { bigint: true });
          if (st.isSymbolicLink()) throw new Error(`source dir ${curRel}: symlink/reparse refused`);
          const real = path.resolve(ops.realpathSync(expectedDir.abs));
          if (real !== expectedDir.real) {
            throw new Error(`source dir ${curRel}: canonical realpath changed`);
          }
        }
      }
    };

    // 1. Copy full package tree to staged.packages / relPath
    for (const entry of pkg.entries) {
      const destRel = path.join(pkg.packageIdentity.relativePath, entry.relativePath);
      const destAbs = path.join(staged.packages, destRel);

      // Revalidate source ancestry and pins before processing entry
      revalidateAncestryAndPins(entry.relativePath);

      if (entry.kind === "directory") {
        // Revalidate source directory identity and realpath before creating destination directory
        assertDirIdentity(entry.identity, entry.abs, `source dir ${entry.relativePath}`, ops.lstatSync);
        const stDir = ops.lstatSync(entry.abs, { bigint: true });
        if (stDir.isSymbolicLink()) throw new Error(`source dir ${entry.relativePath}: symlink/reparse refused`);
        const dirReal = path.resolve(ops.realpathSync(entry.abs));
        if (dirReal !== entry.real) throw new Error(`source dir ${entry.relativePath}: canonical realpath changed`);

        // Destination pre-mkdir authority check
        assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
        revalidatePinnedRoot(session.stagedPin, "staged root", ops);
        assertContainedNoReparse(session.stagedPin, path.dirname(destAbs), "seed dest dir parent", ops, { mustExist: false });

        ops.mkdirSync(destAbs, { recursive: true });

        // Post-mkdir check
        assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
        assertContainedNoReparse(session.stagedPin, destAbs, "seed dest dir after mkdir", ops);
        revalidatePinnedRoot(session.stagedPin, "staged root", ops);
      } else if (entry.kind === "file") {
        // Ensure destination parent directory exists
        assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
        revalidatePinnedRoot(session.stagedPin, "staged root", ops);
        ops.mkdirSync(path.dirname(destAbs), { recursive: true });
        assertContainedNoReparse(session.stagedPin, path.dirname(destAbs), "seed dest dir parent", ops);

        // Stable source read with post-read revalidation of cache/version/ancestor authority
        const srcRead = stableReadFile(
          pkg.versionRoot,
          entry.abs,
          "seed package source file",
          ops,
          entry.identity,
          entry.sha256,
          entry.real,
          () => revalidateAncestryAndPins(entry.relativePath)
        );

        // Immediate destination pre-write check right before writeFileSync
        assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
        revalidatePinnedRoot(session.stagedPin, "staged root", ops);
        assertContainedNoReparse(session.stagedPin, path.dirname(destAbs), "seed dest dir parent pre-write", ops);

        ops.writeFileSync(destAbs, srcRead.buf, { flag: "wx" });

        // Post-write verification
        assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
        revalidatePinnedRoot(session.stagedPin, "staged root", ops);
        assertContainedNoReparse(session.stagedPin, destAbs, "seed dest file after write", ops);
        const destRead = stableReadFile(
          session.stagedPin,
          destAbs,
          "seed dest file verify",
          ops,
          undefined,
          entry.sha256,
          undefined
        );
        if (destRead.hash !== entry.sha256) {
          throw new Error(`seed dest: hash verification failed for ${destAbs}`);
        }
        revalidatePinnedRoot(session.stagedPin, "staged root", ops);
      }
    }

    // 2. Copy nupkg to staged.localSource
    const nupkgEntry = pkg.entries.find((e) => e.kind === "file" && e.relativePath === pkg.nupkgRelativePath);
    if (!nupkgEntry || nupkgEntry.kind !== "file") {
      throw new Error(`seed: nupkg entry ${pkg.nupkgRelativePath} missing from manifest`);
    }
    const localDestAbs = path.join(staged.localSource, pkg.nupkgRelativePath);

    revalidateAncestryAndPins(nupkgEntry.relativePath);

    // Stable source read for nupkg
    const nupkgSrcRead = stableReadFile(
      pkg.versionRoot,
      nupkgEntry.abs,
      "seed localSource nupkg source",
      ops,
      nupkgEntry.identity,
      nupkgEntry.sha256,
      nupkgEntry.real,
      () => revalidateAncestryAndPins(nupkgEntry.relativePath)
    );

    // Immediate destination pre-write check
    assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
    revalidatePinnedRoot(session.stagedPin, "staged root", ops);
    assertContainedNoReparse(session.stagedPin, path.dirname(localDestAbs), "seed localSource parent pre-write", ops);

    ops.writeFileSync(localDestAbs, nupkgSrcRead.buf, { flag: "wx" });

    // Post-write verification
    assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
    revalidatePinnedRoot(session.stagedPin, "staged root", ops);
    assertContainedNoReparse(session.stagedPin, localDestAbs, "seed localSource file after write", ops);
    const destNupkgRead = stableReadFile(
      session.stagedPin,
      localDestAbs,
      "seed localSource nupkg verify",
      ops,
      undefined,
      nupkgEntry.sha256,
      undefined
    );
    if (destNupkgRead.hash !== nupkgEntry.sha256) {
      throw new Error(`seed localSource: hash verification failed for ${localDestAbs}`);
    }
    revalidatePinnedRoot(session.stagedPin, "staged root", ops);
  }
}

export function machineNugetPackages(): string {
  return path.join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".nuget", "packages");
}

function probeDotnet(exe: string): boolean {
  try {
    execFileSync(exe, ["--version"], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

export function resolveUsableDotnet(): string | null {
  const windows = process.platform === "win32";
  const roots = (process.env.PATH ?? "").split(path.delimiter);
  if (process.env.DOTNET_ROOT) roots.push(process.env.DOTNET_ROOT);
  if (windows) {
    for (const dir of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (dir) roots.push(path.join(dir, "dotnet"));
    }
    if (process.env.LocalAppData) roots.push(path.join(process.env.LocalAppData, "Microsoft", "dotnet"));
  } else {
    roots.push("/usr/share/dotnet", "/usr/local/share/dotnet");
  }
  for (const root of new Set(roots)) {
    if (!path.isAbsolute(root)) continue;
    const exe = path.join(root, windows ? "dotnet.exe" : "dotnet");
    if (!fs.existsSync(exe)) continue;
    // /usr/bin/dotnet is commonly a symlink. Pin DOTNET_ROOT to the actual SDK host.
    const resolved = fs.realpathSync(exe);
    if (probeDotnet(resolved)) return resolved;
  }
  return null;
}

export function allowlistedEnv(dotnetExe: string, staged: StagedHarness): NodeJS.ProcessEnv {
  const dotnetDir = path.dirname(dotnetExe);
  const sysRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  return {
    ...(process.platform === "win32" ? {
      PATH: [dotnetDir, path.join(sysRoot, "System32")].join(path.delimiter),
      SystemRoot: sysRoot,
      WINDIR: process.env.WINDIR ?? sysRoot,
    } : {
      PATH: dotnetDir,
      TMPDIR: staged.tmp,
    }),
    TEMP: staged.tmp,
    TMP: staged.tmp,
    DOTNET_ROOT: dotnetDir,
    DOTNET_CLI_HOME: staged.cliHome,
    DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "0",
    DOTNET_NOLOGO: "1",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    DOTNET_MULTILEVEL_LOOKUP: "0",
    DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER: "1",
    MSBUILDDISABLENODEREUSE: "1",
    NUGET_PACKAGES: staged.packages,
    NUGET_HTTP_CACHE_PATH: staged.httpCache,
    NUGET_CERT_REVOCATION_MODE: "offline",
    USERPROFILE: staged.cliHome,
    HOME: staged.cliHome,
    APPDATA: staged.cliHome,
    LOCALAPPDATA: staged.cliHome,
    ProgramFiles: process.env.ProgramFiles,
    "ProgramFiles(x86)": process.env["ProgramFiles(x86)"],
    PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE,
    PATHEXT: process.env.PATHEXT,
    OPENAGENTGRAPH_ROSLYN_HELPER_PATH: staged.candidateDll,
  };
}

function writeNugetConfig(staged: StagedHarness, writeFileSync = fs.writeFileSync): void {
  const gpf = staged.packages.replace(/\\/g, "/");
  const src = staged.localSource.replace(/\\/g, "/");
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="oag-offline" value="${src}" />
  </packageSources>
  <disabledPackageSources>
    <clear />
  </disabledPackageSources>
  <packageRestore>
    <add key="enabled" value="true" />
    <add key="automatic" value="false" />
  </packageRestore>
  <config>
    <add key="globalPackagesFolder" value="${gpf}" />
    <add key="signatureValidationMode" value="accept" />
  </config>
</configuration>
`;
  writeFileSync(staged.nugetConfig, xml);
}

function writeDirectoryBuildProps(projectDir: string, writeFileSync = fs.writeFileSync): void {
  const xml = `<Project>
  <PropertyGroup>
    <BaseIntermediateOutputPath>$(MSBuildThisFileDirectory)obj\\</BaseIntermediateOutputPath>
    <BaseOutputPath>$(MSBuildThisFileDirectory)bin\\</BaseOutputPath>
    <MSBuildProjectExtensionsPath>$(MSBuildThisFileDirectory)obj\\</MSBuildProjectExtensionsPath>
    <RestoreOutputPath>$(MSBuildThisFileDirectory)obj\\</RestoreOutputPath>
    <NuGetAudit>false</NuGetAudit>
  </PropertyGroup>
</Project>
`;
  writeFileSync(path.join(projectDir, "Directory.Build.props"), xml);
}

function fsDiscoveryIo(): DiscoveryIo {
  return {
    readFileSync: fs.readFileSync,
    existsSync: fs.existsSync,
    lstatSync: fs.lstatSync,
    realpathSync: (abs: string) => fs.realpathSync(abs),
    readdirSync: (abs: string) => fs.readdirSync(abs),
  };
}

function runDotnet(
  dotnetExe: string,
  args: string[],
  staged: StagedHarness,
  label: string,
  exec = execFileSync
): void {
  try {
    exec(dotnetExe, args, {
      cwd: staged.root,
      env: allowlistedEnv(dotnetExe, staged),
      stdio: "pipe",
      timeout: 60_000,
    });
  } catch (e) {
    const err = e as { stderr?: Buffer; stdout?: Buffer; message?: string };
    const detail = (err.stderr ?? err.stdout)?.toString("utf8") || err.message || "unknown";
    throw new Error(`${label}: ${detail}`);
  }
}

function mintStagedHandle(
  root: string,
  identity: NodeIdentity,
  projectDir: string,
  stagedPin: PinnedRoot | null = null
): StagedHarness {
  const handle: StagedHarness = Object.freeze({
    root,
    identity,
    candidateDll: path.join(projectDir, "bin", "Release", "net8.0", "RoslynHelper.dll"),
    cliHome: path.join(root, "cli-home"),
    packages: path.join(root, "nuget-packages"),
    httpCache: path.join(root, "nuget-http-cache"),
    tmp: path.join(root, "tmp"),
    logs: path.join(root, "logs"),
    nugetConfig: path.join(root, "NuGet.Config"),
    localSource: path.join(root, "nuget-source"),
    project: path.join(projectDir, "RoslynHelper.csproj"),
    childCloseConfirmed: true,
  });
  SESSIONS.set(handle, {
    generation: nextGeneration++,
    root,
    identity: { ...identity },
    stagedPin,
    disposed: false,
    nextRunId: 1,
    runs: new Map(),
  });
  return handle;
}

function requireSession(handle: object, label: string): PrivateSession {
  if (isHostileProxy(handle)) throw new CleanupAuthorityError(`${label}: proxy handle refused`);
  const session = SESSIONS.get(handle);
  if (!session) throw new CleanupAuthorityError(`${label}: cleanup authority refused`);
  return session;
}

function assertBrandedDirectChild(
  root: string,
  tmpParent: string,
  identity: NodeIdentity,
  lstat: typeof fs.lstatSync,
  realpathSync: (abs: string) => string
): void {
  const base = path.basename(root);
  if (!base.startsWith(STAGED_ROOT_PREFIX)) {
    throw new Error("staged root is not a branded oag-roslyn-baseline child");
  }
  const parent = path.resolve(tmpParent);
  if (path.resolve(path.dirname(root)) !== parent) {
    throw new Error("staged root is not a direct child of the OS temp parent");
  }
  const parentReal = realpathSync(parent);
  const rootReal = realpathSync(root);
  assertPathInside(parentReal, rootReal, "staged root realpath");
  assertDirIdentity(identity, root, "roslyn baseline staged root", lstat);
  const st = lstat(root, { bigint: true });
  if (st.isSymbolicLink()) throw new Error("staged root: symlink/reparse refused");
}

export function createStagedHarness(dotnetExe: string, seams: StagedHarnessSeams = {}): StagedHarness {
  const ops = captureStagedTransactionOps(seams);

  const tmpParent = ops.tmpdir();
  const root = ops.mkdtempSync(path.join(tmpParent, STAGED_ROOT_PREFIX));
  const identity = captureDirIdentity(root, "roslyn baseline staged root", ops.lstatSync);
  const projectDir = path.join(root, "packages", "backend", "scanner-tools", "roslyn-helper");
  const staged = mintStagedHandle(root, identity, projectDir, null);
  const session = requireSession(staged, "createStagedHarness");

  let primaryError: unknown;
  try {
    const stagedPin = pinDirectoryRoot(root, "roslyn baseline staged root", {
      lstatSync: ops.lstatSync,
      realpathSync: ops.realpathSync,
    } as DiscoveryIo);
    session.stagedPin = stagedPin;

    assertBrandedDirectChild(root, tmpParent, identity, ops.lstatSync, ops.realpathSync);
    ops.failAfterProvisionalIdentity?.();
    ops.failAfterAuthority?.();

    const safeMkdir = (dir: string) => {
      assertDirIdentity(session.identity, session.stagedPin!.abs, "staged root", ops.lstatSync);
      revalidatePinnedRoot(session.stagedPin!, "staged root", ops);
      assertContainedNoReparse(session.stagedPin!, path.dirname(dir), "staged dir parent", ops, { mustExist: false });
      ops.mkdirSync(dir, { recursive: true });
      assertContainedNoReparse(session.stagedPin!, dir, "staged dir", ops);
    };

    const safeCopyFile = (src: string, dest: string) => {
      assertDirIdentity(session.identity, session.stagedPin!.abs, "staged root", ops.lstatSync);
      revalidatePinnedRoot(session.stagedPin!, "staged root", ops);
      assertContainedNoReparse(session.stagedPin!, path.dirname(dest), "staged file parent", ops);
      ops.copyFileSync(src, dest);
      assertContainedNoReparse(session.stagedPin!, dest, "staged file", ops);
    };

    safeMkdir(staged.cliHome);
    safeMkdir(staged.packages);
    safeMkdir(staged.httpCache);
    safeMkdir(staged.tmp);
    safeMkdir(staged.logs);
    safeMkdir(staged.localSource);
    safeMkdir(projectDir);
    safeCopyFile(ROSLYN_CSPROJ, staged.project);
    safeCopyFile(ROSLYN_PROGRAM, path.join(projectDir, "Program.cs"));

    assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
    revalidatePinnedRoot(session.stagedPin, "staged root", ops);
    writeDirectoryBuildProps(projectDir, ops.writeFileSync);

    assertDirIdentity(session.identity, session.stagedPin.abs, "staged root", ops.lstatSync);
    revalidatePinnedRoot(session.stagedPin, "staged root", ops);
    writeNugetConfig(staged, ops.writeFileSync);

    if (ops.prepareOffline) {
      ops.prepareOffline(staged);
      return staged;
    }
    const cacheRoot = ops.nugetPackages ?? machineNugetPackages();
    const cachePin = pinDirectoryRoot(cacheRoot, "nuget cache root", {
      lstatSync: ops.lstatSync,
      realpathSync: ops.realpathSync,
    } as DiscoveryIo);

    const plan = buildPinnedStagingPlan(staged.project, cachePin, stagedPin, ops);

    // Call test seam with zero arguments and undefined this
    if (typeof ops.afterDiscoveryBeforeSeed === "function") {
      Reflect.apply(ops.afterDiscoveryBeforeSeed, undefined, []);
    }

    seedOfflinePackagesWithPlan(staged, session, plan, ops);
    runDotnet(
      dotnetExe,
      [
        "restore",
        staged.project,
        "--configfile",
        staged.nugetConfig,
        "--nologo",
        "--disable-build-servers",
        "--packages",
        staged.packages,
        "--verbosity",
        "quiet",
        "/p:NuGetAudit=false",
        "/p:UseSharedCompilation=false",
        `/p:MSBuildProjectExtensionsPath=${path.join(projectDir, "obj")}${path.sep}`,
        `/p:RestoreOutputPath=${path.join(projectDir, "obj")}${path.sep}`,
      ],
      staged,
      "Offline restore failed",
      ops.execFileSync
    );
    runDotnet(
      dotnetExe,
      [
        "build",
        staged.project,
        "-c",
        "Release",
        "--no-restore",
        "--nologo",
        "--disable-build-servers",
        "-v",
        "q",
        "/p:NuGetAudit=false",
        "/p:UseSharedCompilation=false",
      ],
      staged,
      "Staged --no-restore build failed",
      ops.execFileSync
    );
    if (!ops.existsSync(staged.candidateDll)) {
      throw new Error(`Staged build completed but candidate DLL missing: ${staged.candidateDll}`);
    }
    return staged;
  } catch (e) {
    primaryError = e;
  }
  try {
    removeCapturedRoot(staged, {
      rmSync: ops.rmSync,
      existsSync: ops.existsSync,
      lstatSync: ops.lstatSync,
      sleep: ops.sleep,
    });
  } catch (cleanupErr) {
    throw new OrderedTransactionFailure("staged roslyn harness", [primaryError, cleanupErr]);
  }
  throw primaryError;
}

export function removeCapturedRoot(staged: StagedHarness, seams: RemovalSeams = {}): void {
  const session = requireSession(staged, "removeCapturedRoot");
  const rmSync = seams.rmSync ?? fs.rmSync;
  const existsSync = seams.existsSync ?? fs.existsSync;
  const lstat = seams.lstatSync ?? fs.lstatSync;
  const sleep = seams.sleep ?? sleepSync;
  if (session.disposed) {
    if (existsSync(session.root)) {
      throw new Error(`staged root still present after identity-authorized removal: ${session.root}`);
    }
    return;
  }
  let last: unknown;
  for (let attempt = 1; attempt <= RM_MAX_ATTEMPTS; attempt++) {
    assertDirIdentity(session.identity, session.root, "roslyn baseline staged root teardown", lstat);
    const st = lstat(session.root, { bigint: true });
    if (st.isSymbolicLink()) throw new Error("roslyn baseline staged root teardown: symlink/reparse refused");
    try {
      rmSync(session.root, { recursive: true, force: false });
      if (existsSync(session.root)) {
        throw new Error(`staged root still present after identity-authorized removal: ${session.root}`);
      }
      session.disposed = true;
      return;
    } catch (e) {
      last = e;
      const code = extractErrnoCode(e);
      if (!code || !RM_RETRYABLE_CODES.has(code) || attempt === RM_MAX_ATTEMPTS) {
        throw e;
      }
      sleep(RM_RETRY_BASE_MS * attempt);
    }
  }
  throw last;
}

function sessionHasOpenChild(session: PrivateSession): boolean {
  for (const run of session.runs.values()) {
    if (run.state === "pending" || run.state === "acquired") return true;
  }
  return false;
}

export function disposeStagedHarness(staged: StagedHarness, seams: RemovalSeams = {}): void {
  const session = requireSession(staged, "disposeStagedHarness");
  if (session.disposed) return;
  if (sessionHasOpenChild(session)) {
    throw new CloseUnconfirmedError("refuse staged-root removal while child close unconfirmed");
  }
  removeCapturedRoot(staged, seams);
}

function classifyChunk(chunk: unknown): { kind: "bytes" | "string" | "hostile"; n: number } {
  if (typeof chunk === "string") return { kind: "string", n: Buffer.byteLength(chunk) };
  if (chunk === null || (typeof chunk !== "object" && typeof chunk !== "function")) {
    return { kind: "hostile", n: 0 };
  }
  if (isHostileProxy(chunk)) return { kind: "hostile", n: 0 };
  let isBytes = false;
  try {
    isBytes = Buffer.isBuffer(chunk) || nodeIsUint8Array(chunk);
  } catch {
    return { kind: "hostile", n: 0 };
  }
  if (!isBytes) return { kind: "hostile", n: 0 };
  try {
    const n = getTypedArrayByteLength.call(chunk);
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return { kind: "hostile", n: 0 };
    return { kind: "bytes", n };
  } catch {
    return { kind: "hostile", n: 0 };
  }
}

function copyRetainedBytes(chunk: unknown, kind: "bytes" | "string", n: number, take: number): Buffer | null {
  if (take < 0 || take > n) return null;
  if (kind === "string") {
    if (typeof chunk !== "string") return null;
    return Buffer.from(chunk, "utf8").subarray(0, take);
  }
  if (isHostileProxy(chunk)) return null;
  let n2: number;
  try {
    n2 = getTypedArrayByteLength.call(chunk);
  } catch {
    return null;
  }
  if (n2 !== n) return null;
  const view = chunk as Uint8Array;
  const kept = Buffer.alloc(take);
  try {
    for (let i = 0; i < take; i++) {
      const b = view[i];
      if (typeof b !== "number" || !Number.isInteger(b) || b < 0 || b > 255) return null;
      kept[i] = b;
    }
    if (getTypedArrayByteLength.call(chunk) !== n) return null;
  } catch {
    return null;
  }
  return kept;
}

function isValidExclusiveTuple(code: unknown, signal: unknown): boolean {
  if (code !== null && signal !== null) return false;
  if (code === null && signal === null) return false;
  if (code !== null) {
    return typeof code === "number" && Number.isSafeInteger(code) && code >= 0 && code <= 0xffffffff;
  }
  return typeof signal === "string" && signal.length > 0;
}

async function defaultDelay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function runIsolatedChild(
  spec: {
    command: string;
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    seams?: IsolatedChildSeams;
  }
): Promise<IsolatedChildFacts> {
  const seams = spec.seams ?? {};
  const now = seams.now ?? Date.now;
  const delay = seams.delay ?? defaultDelay;
  const deadlineMs = seams.deadlineMs ?? DEFAULT_CHILD_DEADLINE_MS;
  const closeDeadlineMs = seams.closeDeadlineMs ?? DEFAULT_CLOSE_DEADLINE_MS;
  const stdoutCap = seams.stdoutCap ?? MAX_STDOUT;
  const stderrCap = seams.stderrCap ?? MAX_STDERR;
  const stdoutRetainMax = stdoutCap + 1;
  const stderrRetainMax = stderrCap + 1;
  const spawnImpl = seams.spawn ?? (spawn as IsolatedChildSeams["spawn"])!;

  const deadlineAt = now() + deadlineMs;

  let spawnError: unknown = undefined;
  let child: ChildLike | undefined;
  try {
    child = spawnImpl(spec.command, spec.args as string[], {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (e) {
    spawnError = e;
    return {
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      code: null,
      signal: null,
      closed: false,
      timedOut: false,
      overflow: false,
      streamError: null,
      spawnError,
      terminateCount: 0,
      contradiction: "spawn throw",
      stdoutEof: true,
      stderrEof: true,
      acquired: false,
    };
  }
  try {
    seams.onAcquired?.();
  } catch {
    /* acquisition notice must not become a baseline success */
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutTotal = 0;
  let stderrTotal = 0;
  let stdoutRetained = 0;
  let stderrRetained = 0;
  let overflow = false;
  let streamError: string | null = null;
  let contradiction: string | null = null;
  let sawClose = false;
  let firstClose: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let firstExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let stdoutEof = false;
  let stderrEof = false;
  let terminateCount = 0;
  let timedOut = false;
  let published = false;

  const retain = (kind: "stdout" | "stderr", chunk: unknown): void => {
    let classified: { kind: "bytes" | "string" | "hostile"; n: number };
    try {
      classified = classifyChunk(chunk);
    } catch {
      classified = { kind: "hostile", n: 0 };
    }
    if (sawClose) {
      contradiction = contradiction ?? "output after Close";
      return;
    }
    if (classified.kind === "hostile") {
      contradiction = contradiction ?? `hostile ${kind} chunk`;
      return;
    }
    const cap = kind === "stdout" ? stdoutCap : stderrCap;
    const retainMax = kind === "stdout" ? stdoutRetainMax : stderrRetainMax;
    const n = classified.n;
    if (kind === "stdout") {
      stdoutTotal += n;
      if (stdoutTotal > cap) overflow = true;
    } else {
      stderrTotal += n;
      if (stderrTotal > cap) overflow = true;
    }
    const retained = kind === "stdout" ? stdoutRetained : stderrRetained;
    const room = retainMax - retained;
    if (room <= 0) {
      overflow = true;
      return;
    }
    const take = n < room ? n : room;
    const kept = copyRetainedBytes(chunk, classified.kind, n, take);
    if (!kept) {
      contradiction = contradiction ?? `hostile ${kind} chunk`;
      return;
    }
    if (kind === "stdout") {
      stdoutChunks.push(kept);
      stdoutRetained += kept.length;
    } else {
      stderrChunks.push(kept);
      stderrRetained += kept.length;
    }
  };

  const onStdout = (chunk: unknown) => retain("stdout", chunk);
  const onStderr = (chunk: unknown) => retain("stderr", chunk);
  const onStdoutEnd = () => {
    stdoutEof = true;
  };
  const onStderrEnd = () => {
    stderrEof = true;
  };
  const onStdoutErr = () => {
    streamError = streamError ?? "stdout stream error";
  };
  const onStderrErr = () => {
    streamError = streamError ?? "stderr stream error";
  };
  const onError = (err: unknown) => {
    spawnError = spawnError ?? err;
  };
  const onExit = (code: unknown, signal: unknown) => {
    if (firstExit) {
      if (firstExit.code !== code || firstExit.signal !== signal) {
        contradiction = contradiction ?? "duplicate exit mismatch";
      }
      return;
    }
    firstExit = { code: code as number | null, signal: signal as NodeJS.Signals | null };
  };
  const onClose = (code: unknown, signal: unknown) => {
    if (sawClose) {
      contradiction = contradiction ?? "duplicate close";
      return;
    }
    sawClose = true;
    const valid = isValidExclusiveTuple(code, signal);
    if (!published) {
      firstClose = { code: code as number | null, signal: signal as NodeJS.Signals | null };
      if (!valid) contradiction = contradiction ?? "invalid close tuple";
      if (firstExit && (firstExit.code !== firstClose.code || firstExit.signal !== firstClose.signal)) {
        contradiction = contradiction ?? "exit/close mismatch";
      }
    }
    try {
      seams.onPhysicalClose?.({ late: published, valid });
    } catch {
      /* session update must not become a baseline success */
    }
  };

  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);
  child.stdout?.on("end", onStdoutEnd);
  child.stderr?.on("end", onStderrEnd);
  child.stdout?.on("error", onStdoutErr);
  child.stderr?.on("error", onStderrErr);
  child.on("error", onError);
  child.on("exit", onExit);
  child.on("close", onClose);

  const terminateOnce = (): void => {
    if (!child || terminateCount > 0) return;
    terminateCount = 1;
    try {
      child.kill?.();
    } catch {
      /* ignore */
    }
  };

  while (
    !sawClose &&
    spawnError === undefined &&
    streamError === null &&
    !overflow &&
    contradiction === null &&
    now() < deadlineAt
  ) {
    await delay(10);
  }

  if (!sawClose) {
    if (now() >= deadlineAt && spawnError === undefined && streamError === null && !overflow) {
      timedOut = true;
    }
    terminateOnce();
    const closeBy = now() + closeDeadlineMs;
    while (!sawClose && now() < closeBy) {
      await delay(10);
    }
  }

  published = true;
  return {
    stdout: Buffer.concat(stdoutChunks, stdoutRetained),
    stderr: Buffer.concat(stderrChunks, stderrRetained),
    code: firstClose?.code ?? null,
    signal: firstClose?.signal ?? null,
    closed: sawClose,
    timedOut,
    overflow,
    streamError,
    spawnError,
    terminateCount,
    contradiction,
    stdoutEof,
    stderrEof,
    acquired: true,
  };
}

export function decodeExactJsonLfFrame(buf: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error("isolated baseline child stdout is not fatal UTF-8");
  }
  if (text.includes("\r")) throw new Error("isolated baseline child stdout contains CR");
  const lastNl = text.lastIndexOf("\n");
  if (lastNl < 0) throw new Error("isolated baseline child stdout missing final LF");
  if (lastNl !== text.length - 1) {
    throw new Error("isolated baseline child stdout has suffix bytes after LF");
  }
  if (text.indexOf("\n") !== lastNl) {
    throw new Error("isolated baseline child stdout must be exactly one JSON frame + LF");
  }
  const body = text.slice(0, -1);
  if (body.length === 0) throw new Error("isolated baseline child stdout empty JSON frame");
  if (/^\s|\s$/.test(body)) throw new Error("isolated baseline child stdout has surrounding whitespace");
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("isolated baseline child did not emit JSON result");
  }
}

function inspect<T>(label: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(label)) throw e;
    throw new Error(`${label} failed property inspection`);
  }
}

function assertPlainObject(value: unknown, label: string): asserts value is object {
  if (isHostileProxy(value)) throw new Error(`${label}: proxy refused`);
  if (value === null || typeof value !== "object") throw new Error(`${label} must be a plain data object`);
  if (inspect(label, () => Array.isArray(value))) throw new Error(`${label} must not be an array`);
  const proto = inspect(label, () => Object.getPrototypeOf(value));
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${label} must not be a class instance or exotic prototype`);
  }
}

function assertExactKeys(obj: object, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  const keys = inspect(label, () => Reflect.ownKeys(obj));
  const stringKeys: string[] = [];
  for (const key of keys) {
    if (typeof key === "symbol") throw new Error(`${label} must not have symbol keys`);
    stringKeys.push(key);
    const desc = inspect(label, () => Object.getOwnPropertyDescriptor(obj, key));
    if (!desc) throw new Error(`${label} missing descriptor for ${key}`);
    if (typeof desc.get === "function" || typeof desc.set === "function") {
      throw new Error(`${label} property ${key} must be a data field, not an accessor`);
    }
    if (!desc.enumerable) throw new Error(`${label} property ${key} must be enumerable`);
    if (!allowedSet.has(key)) throw new Error(`${label} has unknown key: ${key}`);
  }
  const sortedOwn = [...stringKeys].sort();
  const expected = [...allowed].sort();
  if (sortedOwn.length !== expected.length) {
    throw new Error(`${label} key set invalid: got [${sortedOwn.join(",")}] expected [${expected.join(",")}]`);
  }
  for (let i = 0; i < expected.length; i++) {
    if (sortedOwn[i] !== expected[i]) {
      throw new Error(`${label} unexpected key ${sortedOwn[i]}`);
    }
  }
}

function readData(obj: object, key: string, label: string): unknown {
  const desc = inspect(label, () => Object.getOwnPropertyDescriptor(obj, key));
  if (!desc || desc.get !== undefined || desc.set !== undefined) {
    throw new Error(`${label} property ${key} must be a data field, not an accessor`);
  }
  return desc.value;
}

function assertBoundedString(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  if (value.length > max) throw new Error(`${label} exceeds ${max} chars`);
  return value;
}

function assertFiniteNumber(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
  if (value < min || value > max) throw new Error(`${label} out of bounds`);
  return value;
}

function assertBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function readPlainArray(value: unknown, label: string): unknown[] {
  if (isHostileProxy(value)) throw new Error(`${label}: proxy refused`);
  if (!inspect(label, () => Array.isArray(value))) throw new Error(`${label} must be an array`);
  const arr = value as unknown[];
  const lengthDesc = inspect(label, () => Object.getOwnPropertyDescriptor(arr, "length"));
  if (
    !lengthDesc ||
    lengthDesc.get !== undefined ||
    lengthDesc.set !== undefined ||
    typeof lengthDesc.value !== "number" ||
    !Number.isSafeInteger(lengthDesc.value) ||
    lengthDesc.value < 0
  ) {
    throw new Error(`${label} length invalid`);
  }
  const len = lengthDesc.value;
  if (len > MAX_ARRAY) throw new Error(`${label} exceeds ${MAX_ARRAY} items`);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const desc = inspect(label, () => Object.getOwnPropertyDescriptor(arr, String(i)));
    if (!desc) throw new Error(`${label}[${i}] missing`);
    if (typeof desc.get === "function" || typeof desc.set === "function") {
      throw new Error(`${label}[${i}] must be a data field, not an accessor`);
    }
    out.push(desc.value);
  }
  return out;
}

export function validateChildBaseline(parsed: unknown, requestedFixture: string): ChildBaseline {
  assertPlainObject(parsed, "child baseline");
  assertExactKeys(parsed, CHILD_KEYS, "child baseline");
  const ok = readData(parsed, "ok", "child baseline");
  if (ok !== true) throw new Error("isolated baseline child result not ok");
  const fixture = assertBoundedString(readData(parsed, "fixture", "child baseline"), "fixture", MAX_FIXTURE_CHARS);
  if (fixture !== requestedFixture) {
    throw new Error(`isolated baseline child fixture mismatch: ${fixture} != ${requestedFixture}`);
  }
  const totalMs = assertFiniteNumber(readData(parsed, "totalMs", "child baseline"), "totalMs", 0, MAX_TOTAL_MS);
  const stageRaw = readPlainArray(readData(parsed, "stageIds", "child baseline"), "stageIds");
  if (stageRaw.length > MAX_STAGE_IDS) throw new Error("stageIds exceeds bound");
  const stageIds: GraphWorkflowStageId[] = [];
  for (const stage of stageRaw) {
    const s = assertBoundedString(stage, "stageId", 64);
    if (!CLOSED_STAGE_SET.has(s)) throw new Error(`unknown stage id: ${s}`);
    stageIds.push(s as GraphWorkflowStageId);
  }
  const baselineRaw = readData(parsed, "baseline", "child baseline");
  assertPlainObject(baselineRaw, "baseline");
  assertExactKeys(baselineRaw, BASELINE_KEYS, "baseline");
  const version = assertBoundedString(readData(baselineRaw, "version", "baseline"), "version", MAX_VERSION_CHARS);
  const pathQualityPassRate = assertFiniteNumber(
    readData(baselineRaw, "pathQualityPassRate", "baseline"),
    "pathQualityPassRate",
    0,
    1
  );
  const queryModePassRate = assertFiniteNumber(
    readData(baselineRaw, "queryModePassRate", "baseline"),
    "queryModePassRate",
    0,
    1
  );
  const pathQuality: ChildBaseline["baseline"]["pathQuality"] = [];
  for (const entry of readPlainArray(readData(baselineRaw, "pathQuality", "baseline"), "pathQuality")) {
    assertPlainObject(entry, "pathQuality[]");
    assertExactKeys(entry, PATH_QUALITY_KEYS, "pathQuality[]");
    const metricsRaw = readData(entry, "metrics", "pathQuality[]");
    assertPlainObject(metricsRaw, "pathQuality[].metrics");
    assertExactKeys(metricsRaw, METRICS_KEYS, "pathQuality[].metrics");
    pathQuality.push({
      from: assertBoundedString(readData(entry, "from", "pathQuality[]"), "from", MAX_PATH_CHARS),
      to: assertBoundedString(readData(entry, "to", "pathQuality[]"), "to", MAX_PATH_CHARS),
      passed: assertBoolean(readData(entry, "passed", "pathQuality[]"), "pathQuality[].passed"),
      metrics: {
        endpointFidelityOk: assertBoolean(
          readData(metricsRaw, "endpointFidelityOk", "pathQuality[].metrics"),
          "endpointFidelityOk"
        ),
      },
    });
  }
  const queryMode: ChildBaseline["baseline"]["queryMode"] = [];
  for (const entry of readPlainArray(readData(baselineRaw, "queryMode", "baseline"), "queryMode")) {
    assertPlainObject(entry, "queryMode[]");
    assertExactKeys(entry, QUERY_MODE_KEYS, "queryMode[]");
    queryMode.push({
      passed: assertBoolean(readData(entry, "passed", "queryMode[]"), "queryMode[].passed"),
    });
  }
  const symbols = readPlainArray(readData(parsed, "symbols", "child baseline"), "symbols").map((s, i) =>
    assertBoundedString(s, `symbols[${i}]`, MAX_PATH_CHARS)
  );
  const paths = readPlainArray(readData(parsed, "paths", "child baseline"), "paths").map((s, i) =>
    assertBoundedString(s, `paths[${i}]`, MAX_PATH_CHARS)
  );
  return {
    ok: true,
    fixture,
    stageIds,
    totalMs,
    baseline: {
      version,
      pathQuality,
      queryMode,
      pathQualityPassRate,
      queryModePassRate,
    },
    symbols,
    paths,
  };
}

export function parseChildBaseline(buf: Buffer, requestedFixture: string): ChildBaseline {
  return validateChildBaseline(decodeExactJsonLfFrame(buf), requestedFixture);
}

export async function runIsolatedBaseline(
  staged: StagedHarness,
  dotnetExe: string,
  fixtureAbs: string,
  fixture: string,
  seams?: IsolatedChildSeams
): Promise<ChildBaseline> {
  const session = requireSession(staged, "runIsolatedBaseline");
  if (session.disposed) {
    throw new CleanupAuthorityError("runIsolatedBaseline: disposed handle cannot start a child");
  }
  const token: RunToken = { id: session.nextRunId++, state: "pending" };
  session.runs.set(token.id, token);
  const facts = await runIsolatedChild({
    command: process.execPath,
    args: ["--import", pathToFileURL(TSX_LOADER).href, CHILD_SCRIPT, fixtureAbs, fixture],
    cwd: staged.root,
    env: allowlistedEnv(dotnetExe, staged),
    seams: {
      ...seams,
      onAcquired: () => {
        if (token.state === "pending") token.state = "acquired";
        seams?.onAcquired?.();
      },
      onPhysicalClose: (event) => {
        if (token.state === "pending" || token.state === "acquired") token.state = "closed";
        seams?.onPhysicalClose?.(event);
      },
    },
  });
  if (!facts.acquired) {
    if (token.state === "pending") {
      token.state = "retired";
      session.runs.delete(token.id);
    }
    throw new Error(`isolated baseline child spawn failed: ${formatChildFailure(facts.spawnError)}`);
  }
  if (token.state === "pending") {
    token.state = "acquired";
    if (facts.closed) token.state = "closed";
  } else if (facts.closed && token.state === "acquired") {
    token.state = "closed";
  }
  if (!facts.closed) {
    throw new CloseUnconfirmedError(
      `isolated baseline child close unconfirmed; terminateCount=${facts.terminateCount}`
    );
  }
  if (facts.spawnError !== undefined) {
    throw new Error(`isolated baseline child spawn failed: ${formatChildFailure(facts.spawnError)}`);
  }
  if (facts.streamError) throw new Error(`isolated baseline child ${facts.streamError}`);
  if (facts.overflow) throw new Error("isolated baseline child output overflow");
  if (facts.timedOut) throw new Error("isolated baseline child deadline exceeded");
  if (facts.contradiction) throw new Error(`isolated baseline child contradiction: ${facts.contradiction}`);
  if (!facts.stdoutEof || !facts.stderrEof) {
    throw new Error("isolated baseline child stdout/stderr EOF unconfirmed");
  }
  if (facts.signal !== null) {
    throw new Error(`isolated baseline child signaled ${facts.signal}; stderr=${facts.stderr.toString("utf8").slice(0, 500)}`);
  }
  if (facts.code !== 0) {
    throw new Error(
      `isolated baseline child exited ${facts.code}; stderr=${facts.stderr.toString("utf8").slice(0, 800)}`
    );
  }
  return parseChildBaseline(facts.stdout, fixture);
}

export function fixtureRoot(...segments: string[]): string {
  return path.resolve(REPO_ROOT, "tests", "fixtures", "graph", ...segments);
}
