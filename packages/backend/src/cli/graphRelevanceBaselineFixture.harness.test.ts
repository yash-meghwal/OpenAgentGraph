/**
 * TEST-ONLY D/E regressions for the staged Roslyn relevance-baseline harness.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  CleanupAuthorityError,
  CloseUnconfirmedError,
  OrderedTransactionFailure,
  ROSLYN_CSPROJ,
  allowlistedEnv,
  assertDirIdentity,
  assertNugetPackageId,
  captureDirIdentity,
  createStagedHarness,
  decodeExactJsonLfFrame,
  discoverOfflinePackageClosure,
  disposeStagedHarness,
  exactVersionFromRange,
  extractErrnoCode,
  formatChildFailure,
  parseChildBaseline,
  parseCsprojPackageReferences,
  parseVersionSpec,
  pinDirectoryRoot,
  removeCapturedRoot,
  runIsolatedBaseline,
  runIsolatedChild,
  sleepSync,
  validateChildBaseline,
  type NodeIdentity,
  type PackageIdentity,
  type StagedHarness,
  type StagedHarnessSeams,
} from "./graphRelevanceBaselineFixture.harness.js";

const HARNESS_SRC = fs.readFileSync(fileURLToPath(new URL("./graphRelevanceBaselineFixture.harness.ts", import.meta.url)), "utf8");

function sampleBaseline(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    fixture: "fixture-next-app",
    stageIds: ["workspace_detection"],
    totalMs: 1,
    baseline: {
      version: "1.0",
      pathQuality: [],
      queryMode: [{ passed: true }],
      pathQualityPassRate: 1,
      queryModePassRate: 1,
    },
    symbols: [],
    paths: [],
    ...overrides,
  };
}

function frameOf(obj: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(obj)}\n`, "utf8");
}

function dirStat(dev: bigint, ino: bigint) {
  return {
    dev,
    ino,
    isSymbolicLink: () => false,
    isDirectory: () => true,
    isFile: () => false,
  };
}

function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    delay: async (ms: number) => {
      t += ms;
    },
  };
}

function fakeChild() {
  const bus = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  let killed = 0;
  return {
    get killed() {
      return killed;
    },
    stdout,
    stderr,
    on: bus.on.bind(bus),
    emit: bus.emit.bind(bus),
    kill: () => {
      killed += 1;
      return true;
    },
  };
}

function normKey(abs: string): string {
  return path.resolve(abs).replace(/\\/g, "/");
}

type MemoryDiscoveryExtra = {
  cacheRoot?: string;
  extraDirs?: string[];
  reparse?: ReadonlySet<string> | ((abs: string) => boolean);
  realpathMap?: Record<string, string>;
  rootIno?: bigint;
  readLog?: string[];
};

function memoryDiscovery(files: Record<string, string>, extra: MemoryDiscoveryExtra = {}) {
  const fileMap = new Map<string, string>();
  for (const [k, v] of Object.entries(files)) fileMap.set(normKey(k), v);
  const dirs = new Set<string>();
  if (extra.cacheRoot) dirs.add(normKey(extra.cacheRoot));
  for (const d of extra.extraDirs ?? []) dirs.add(normKey(d));
  for (const key of fileMap.keys()) {
    let cur = key;
    for (;;) {
      const parent = normKey(path.dirname(cur));
      if (parent === cur) break;
      dirs.add(parent);
      cur = parent;
    }
  }
  const isReparse = (abs: string): boolean => {
    if (!extra.reparse) return false;
    if (typeof extra.reparse === "function") return extra.reparse(abs);
    return extra.reparse.has(normKey(abs));
  };
  const inoOf = (abs: string): bigint => {
    const n = normKey(abs);
    if (extra.cacheRoot && n === normKey(extra.cacheRoot)) return extra.rootIno ?? 1n;
    let h = 2n;
    for (let i = 0; i < n.length; i++) h = (h * 33n + BigInt(n.charCodeAt(i))) & 0xffffffffn;
    return h + 10n;
  };
  return {
    readFileSync: (abs: string) => {
      extra.readLog?.push(normKey(abs));
      const key = normKey(abs);
      if (!fileMap.has(key)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return fileMap.get(key)!;
    },
    existsSync: (abs: string) => {
      const key = normKey(abs);
      return fileMap.has(key) || dirs.has(key);
    },
    lstatSync: ((abs: string) => {
      const key = normKey(abs);
      if (isReparse(abs)) {
        return {
          dev: 1n,
          ino: 99n,
          isSymbolicLink: () => true,
          isDirectory: () => false,
          isFile: () => false,
        };
      }
      if (fileMap.has(key)) {
        return {
          dev: 1n,
          ino: inoOf(abs),
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isFile: () => true,
        };
      }
      if (dirs.has(key)) {
        return {
          dev: 1n,
          ino: inoOf(abs),
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
        };
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }) as unknown as typeof fs.lstatSync,
    realpathSync: (abs: string) => {
      const key = normKey(abs);
      if (extra.realpathMap && extra.realpathMap[key]) return extra.realpathMap[key]!;
      return path.resolve(abs);
    },
    readdirSync: (abs: string) => {
      const prefix = normKey(abs) + "/";
      const names = new Set<string>();
      for (const key of [...fileMap.keys(), ...dirs]) {
        if (key.startsWith(prefix)) {
          const rest = key.slice(prefix.length);
          const name = rest.split("/")[0];
          if (name) names.add(name);
        }
      }
      return [...names];
    },
  };
}

const fakeParent = path.resolve("fake");
const fakeRoot = path.join(fakeParent, "oag-roslyn-baseline-TEST");

function mintLiveHarness(rm: ReturnType<typeof vi.fn> = vi.fn()): { handle: StagedHarness; rm: ReturnType<typeof vi.fn> } {
  const handle = createStagedHarness("dotnet", {
    tmpdir: () => fakeParent,
    mkdtempSync: () => fakeRoot,
    realpathSync: (abs: string) => abs,
    lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    mkdirSync: (() => undefined) as unknown as typeof fs.mkdirSync,
    copyFileSync: () => undefined,
    writeFileSync: () => undefined,
    rmSync: rm,
    existsSync: () => false,
    sleep: () => undefined,
    prepareOffline: () => undefined,
  });
  return { handle, rm };
}

function writeMemPkg(
  files: Record<string, string>,
  cache: string,
  id: string,
  version: string,
  nuspecBody: string
): void {
  const dir = `${cache.replace(/\\/g, "/")}/${id.toLowerCase()}/${version}`;
  files[`${dir}/${id.toLowerCase()}.nuspec`] = `<?xml version="1.0"?><package><metadata>${nuspecBody}</metadata></package>`;
  files[`${dir}/${id.toLowerCase()}.${version}.nupkg`] = "nupkg";
}

describe("D1 offline package discovery", () => {
  it("harness source does not read repo-local project.assets.json or helper DLL as inputs", () => {
    expect(HARNESS_SRC).not.toMatch(/project\.assets\.json/);
    expect(HARNESS_SRC).not.toMatch(/ROSLYN_ASSETS/);
    expect(HARNESS_SRC).not.toMatch(/ROSLYN_HELPER_DLL/);
    expect(HARNESS_SRC).toMatch(/RoslynHelper\.csproj/);
    expect(HARNESS_SRC).toMatch(/discoverOfflinePackageClosure/);
  });

  it("walks csproj PackageReference then cache nuspecs and exact archives", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup>
          <PackageReference Include="Foo" Version="1.2.3" />
        </ItemGroup></Project>`,
    };
    writeMemPkg(
      files,
      cache,
      "Foo",
      "1.2.3",
      `<id>Foo</id><version>1.2.3</version><dependencies>
        <group targetFramework="net8.0">
          <dependency id="Bar" version="[1.0.0, 1.0.0]" />
        </group>
      </dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "Bar",
      "1.0.0",
      `<id>Bar</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`
    );
    const closure = discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }));
    expect(closure.map((p: PackageIdentity) => p.relativePath).sort()).toEqual(["bar/1.0.0", "foo/1.2.3"]);
  });

  it("stops with the exact unresolved package when cache metadata is missing", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup><PackageReference Include="Missing.Pkg" Version="9.9.9" /></ItemGroup></Project>`,
    };
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }))).toThrow(
      "unresolved package Missing.Pkg 9.9.9"
    );
  });

  it("stops with the exact unresolved range when a nuspec range is not a single version", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup><PackageReference Include="Foo" Version="1.0.0" /></ItemGroup></Project>`,
    };
    writeMemPkg(
      files,
      cache,
      "Foo",
      "1.0.0",
      `<id>Foo</id><version>1.0.0</version><dependencies>
        <group targetFramework="net8.0">
          <dependency id="Bar" version="[2.0.0,3.0.0)" />
        </group>
      </dependencies>`
    );
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }))).toThrow(
      "unresolved package/range Bar [2.0.0,3.0.0)"
    );
  });

  it("unifies cousin lower-bound versions to the highest requested cache identity", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup><PackageReference Include="Foo" Version="1.0.0" /></ItemGroup></Project>`,
    };
    writeMemPkg(
      files,
      cache,
      "Foo",
      "1.0.0",
      `<id>Foo</id><version>1.0.0</version><dependencies>
        <group targetFramework="net8.0">
          <dependency id="Bar" version="1.0.0" />
          <dependency id="Baz" version="2.0.0" />
        </group>
      </dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "Bar",
      "1.0.0",
      `<id>Bar</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "Bar",
      "2.0.0",
      `<id>Bar</id><version>2.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "Baz",
      "2.0.0",
      `<id>Baz</id><version>2.0.0</version><dependencies>
        <group targetFramework="net8.0">
          <dependency id="Bar" version="2.0.0" />
        </group>
      </dependencies>`
    );
    const closure = discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }));
    expect(closure.map((p) => p.relativePath).sort()).toEqual(["bar/2.0.0", "baz/2.0.0", "foo/1.0.0"]);
  });

  it("tracked RoslynHelper.csproj PackageReferences are exact versions", () => {
    const xml = fs.readFileSync(ROSLYN_CSPROJ, "utf8");
    const refs = parseCsprojPackageReferences(xml);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(exactVersionFromRange(ref.version), ref.id).toBe(ref.version);
    }
  });

  it("rejects traversal, absolute, separator, and malformed version identities", () => {
    expect(() => assertNugetPackageId("../escape", "id")).toThrow("invalid package id");
    expect(() => assertNugetPackageId("C:\\\\abs", "id")).toThrow("invalid package id");
    expect(() => assertNugetPackageId("foo/bar", "id")).toThrow("invalid package id");
    expect(() => assertNugetPackageId("foo\\bar", "id")).toThrow("invalid package id");
    expect(parseVersionSpec("1.0.0-beta")).toBeNull();
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup><PackageReference Include="../escape" Version="1.0.0" /></ItemGroup></Project>`,
    };
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }))).toThrow("invalid package id");
  });

  it("rejects mismatched nuspec id/version and symlink cache entries", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup><PackageReference Include="Foo" Version="1.0.0" /></ItemGroup></Project>`,
    };
    writeMemPkg(files, cache, "Foo", "1.0.0", `<id>Bar</id><version>9.9.9</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }))).toThrow("nuspec identity mismatch");
    const io = {
      ...memoryDiscovery(files, { cacheRoot: cache }),
      lstatSync: (() => ({
        ...dirStat(1n, 1n),
        isSymbolicLink: () => true,
      })) as unknown as typeof fs.lstatSync,
    };
    files[csprojPath] = `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup><PackageReference Include="Ok" Version="1.0.0" /></ItemGroup></Project>`;
    writeMemPkg(files, cache, "Ok", "1.0.0", `<id>Ok</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, io)).toThrow("symlink/reparse refused");
  });

  it("discards packages reachable only from superseded versions", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup>
          <PackageReference Include="A" Version="1.0.0" />
          <PackageReference Include="Up" Version="1.0.0" />
        </ItemGroup></Project>`,
    };
    writeMemPkg(
      files,
      cache,
      "A",
      "1.0.0",
      `<id>A</id><version>1.0.0</version><dependencies><group targetFramework="net8.0"><dependency id="Old" version="1.0.0" /></group></dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "A",
      "2.0.0",
      `<id>A</id><version>2.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "Up",
      "1.0.0",
      `<id>Up</id><version>1.0.0</version><dependencies><group targetFramework="net8.0"><dependency id="A" version="2.0.0" /></group></dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "Old",
      "1.0.0",
      `<id>Old</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`
    );
    const closure = discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }));
    expect(closure.map((p) => p.relativePath)).toEqual(["a/2.0.0", "up/1.0.0"]);
  });

  it("handles a dependency cycle with deterministic order", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup><PackageReference Include="A" Version="1.0.0" /></ItemGroup></Project>`,
    };
    writeMemPkg(
      files,
      cache,
      "A",
      "1.0.0",
      `<id>A</id><version>1.0.0</version><dependencies><group targetFramework="net8.0"><dependency id="B" version="1.0.0" /></group></dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "B",
      "1.0.0",
      `<id>B</id><version>1.0.0</version><dependencies><group targetFramework="net8.0"><dependency id="A" version="1.0.0" /></group></dependencies>`
    );
    const closure = discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }));
    expect(closure.map((p) => p.relativePath)).toEqual(["a/1.0.0", "b/1.0.0"]);
  });

  it("stops on conflicting unsupported exact ranges", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
        <ItemGroup>
          <PackageReference Include="A" Version="1.0.0" />
          <PackageReference Include="B" Version="1.0.0" />
        </ItemGroup></Project>`,
    };
    writeMemPkg(
      files,
      cache,
      "A",
      "1.0.0",
      `<id>A</id><version>1.0.0</version><dependencies><group targetFramework="net8.0"><dependency id="Bar" version="[1.0.0, 1.0.0]" /></group></dependencies>`
    );
    writeMemPkg(
      files,
      cache,
      "B",
      "1.0.0",
      `<id>B</id><version>1.0.0</version><dependencies><group targetFramework="net8.0"><dependency id="Bar" version="[2.0.0, 2.0.0]" /></group></dependencies>`
    );
    writeMemPkg(files, cache, "Bar", "1.0.0", `<id>Bar</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    writeMemPkg(files, cache, "Bar", "2.0.0", `<id>Bar</id><version>2.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }))).toThrow(
      "conflicting exact versions"
    );
  });
});

function tinyCsproj(id: string, version: string): string {
  return `<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
    <ItemGroup><PackageReference Include="${id}" Version="${version}" /></ItemGroup></Project>`;
}

function rmTreeNoFollow(abs: string): void {
  for (let attempt = 0; attempt < 10; attempt++) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    try {
      if (st.isSymbolicLink() || st.isFile()) {
        fs.unlinkSync(abs);
        return;
      }
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(abs)) rmTreeNoFollow(path.join(abs, name));
        fs.rmdirSync(abs);
        return;
      }
    } catch (e) {
      if (attempt === 9) throw e;
      sleepSync(25);
    }
  }
}

function tryJunction(target: string, link: string): string | null {
  try {
    fs.symlinkSync(target, link, "junction");
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : "junction create failed";
  }
}

describe("D cache/staged reparse containment", () => {
  it("refuses a package-id ancestor junction before any outside read", () => {
    const cache = "C:/nuget-cache";
    const outside = "C:/outside";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = {
      [csprojPath]: tinyCsproj("Pkg", "1.0.0"),
    };
    writeMemPkg(
      files,
      outside,
      "Pkg",
      "1.0.0",
      `<id>Pkg</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`
    );
    const readLog: string[] = [];
    const io = memoryDiscovery(files, {
      cacheRoot: cache,
      extraDirs: [cache],
      reparse: new Set([normKey(`${cache}/pkg`)]),
      realpathMap: { [normKey(`${cache}/pkg`)]: path.resolve(`${outside}/pkg`) },
      readLog,
    });
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, io)).toThrow(/symlink\/reparse refused/);
    expect(readLog.some((p) => p.replace(/\\/g, "/").includes("/outside/"))).toBe(false);
  });

  it("refuses a cache root that is itself a junction", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = { [csprojPath]: tinyCsproj("Pkg", "1.0.0") };
    writeMemPkg(files, cache, "Pkg", "1.0.0", `<id>Pkg</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    const io = memoryDiscovery(files, {
      cacheRoot: cache,
      reparse: new Set([normKey(cache)]),
    });
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, io)).toThrow(/symlink\/reparse refused/);
  });

  it("refuses version-directory, nuspec, and nupkg reparse entries", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = { [csprojPath]: tinyCsproj("Pkg", "1.0.0") };
    writeMemPkg(files, cache, "Pkg", "1.0.0", `<id>Pkg</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    const versionDir = normKey(`${cache}/pkg/1.0.0`);
    const nuspec = normKey(`${cache}/pkg/1.0.0/pkg.nuspec`);
    const nupkg = normKey(`${cache}/pkg/1.0.0/pkg.1.0.0.nupkg`);
    for (const target of [versionDir, nuspec, nupkg]) {
      const io = memoryDiscovery(files, { cacheRoot: cache, reparse: new Set([target]) });
      expect(() => discoverOfflinePackageClosure(csprojPath, cache, io), target).toThrow(/symlink\/reparse refused/);
    }
  });

  it("refuses canonical realpath outside the cache root despite lexical containment", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = { [csprojPath]: tinyCsproj("Pkg", "1.0.0") };
    writeMemPkg(files, cache, "Pkg", "1.0.0", `<id>Pkg</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    const io = memoryDiscovery(files, {
      cacheRoot: cache,
      realpathMap: {
        [normKey(`${cache}/pkg/1.0.0/pkg.nuspec`)]: path.resolve("C:/escaped/pkg.nuspec"),
      },
    });
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, io)).toThrow(/escaped/);
  });

  it("refuses cache-root replacement between discovery steps", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = { [csprojPath]: tinyCsproj("Pkg", "1.0.0") };
    writeMemPkg(files, cache, "Pkg", "1.0.0", `<id>Pkg</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    let reads = 0;
    const base = memoryDiscovery(files, { cacheRoot: cache, rootIno: 1n });
    const io = {
      ...base,
      lstatSync: ((abs: string, opts?: unknown) => {
        if (normKey(abs) === normKey(cache) && reads > 0) {
          return dirStat(1n, 77n);
        }
        return base.lstatSync(abs, opts as never);
      }) as typeof fs.lstatSync,
      readFileSync: (abs: string, enc?: BufferEncoding) => {
        reads += 1;
        return base.readFileSync(abs, enc);
      },
    };
    expect(() => discoverOfflinePackageClosure(csprojPath, cache, io)).toThrow(/replaced/);
  });

  it("ordinary memory graph remains accepted with explicit safe identity facts", () => {
    const cache = "C:/nuget-cache";
    const csprojPath = "C:/proj/RoslynHelper.csproj";
    const files: Record<string, string> = { [csprojPath]: tinyCsproj("Foo", "1.2.3") };
    writeMemPkg(
      files,
      cache,
      "Foo",
      "1.2.3",
      `<id>Foo</id><version>1.2.3</version><dependencies>
        <group targetFramework="net8.0"><dependency id="Bar" version="[1.0.0, 1.0.0]" /></group>
      </dependencies>`
    );
    writeMemPkg(files, cache, "Bar", "1.0.0", `<id>Bar</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`);
    const closure = discoverOfflinePackageClosure(csprojPath, cache, memoryDiscovery(files, { cacheRoot: cache }));
    expect(closure.map((p) => p.relativePath)).toEqual(["bar/1.0.0", "foo/1.2.3"]);
  });

  it("refuses a real package-id junction and nested reparse before outside read or staged write", () => {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), "oag-roslyn-contain-"));
    try {
      const cache = path.join(probe, "cache");
      const outside = path.join(probe, "outside", "pkg");
      fs.mkdirSync(path.join(outside, "1.0.0"), { recursive: true });
      fs.writeFileSync(
        path.join(outside, "1.0.0", "pkg.nuspec"),
        `<?xml version="1.0"?><package><metadata><id>Pkg</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies></metadata></package>`
      );
      fs.writeFileSync(path.join(outside, "1.0.0", "pkg.1.0.0.nupkg"), "nupkg");
      fs.mkdirSync(cache, { recursive: true });
      const junctionErr = tryJunction(outside, path.join(cache, "pkg"));
      const csprojPath = path.join(probe, "RoslynHelper.csproj");
      fs.writeFileSync(csprojPath, tinyCsproj("Pkg", "1.0.0"));
      if (junctionErr) {
        const files: Record<string, string> = {
          [csprojPath.replace(/\\/g, "/")]: tinyCsproj("Pkg", "1.0.0"),
        };
        writeMemPkg(
          files,
          "C:/nuget-cache",
          "Pkg",
          "1.0.0",
          `<id>Pkg</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies>`
        );
        const readLog: string[] = [];
        expect(() =>
          discoverOfflinePackageClosure(
            csprojPath.replace(/\\/g, "/"),
            "C:/nuget-cache",
            memoryDiscovery(files, {
              cacheRoot: "C:/nuget-cache",
              reparse: new Set([normKey("C:/nuget-cache/pkg")]),
              readLog,
            })
          )
        ).toThrow(/symlink\/reparse refused/);
        expect(readLog.some((p) => /\/outside\//i.test(p))).toBe(false);
        return;
      }
      const reads: string[] = [];
      const orig = fs.readFileSync.bind(fs);
      const spy = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        reads.push(String(p));
        return orig(p as fs.PathLike, ...(rest as []));
      }) as typeof fs.readFileSync;
      const io = {
        readFileSync: spy,
        existsSync: fs.existsSync,
        lstatSync: fs.lstatSync,
        realpathSync: (abs: string) => fs.realpathSync(abs),
      };
      expect(() => discoverOfflinePackageClosure(csprojPath, cache, io)).toThrow(/symlink\/reparse refused/);
      expect(reads.some((p) => path.resolve(p).toLowerCase().startsWith(path.resolve(outside).toLowerCase()))).toBe(
        false
      );

      const nestedSrc = path.join(probe, "nested-cache", "foo", "1.0.0");
      fs.mkdirSync(path.join(nestedSrc, "lib"), { recursive: true });
      fs.writeFileSync(
        path.join(nestedSrc, "foo.nuspec"),
        `<?xml version="1.0"?><package><metadata><id>Foo</id><version>1.0.0</version><dependencies><group targetFramework="net8.0" /></dependencies></metadata></package>`
      );
      fs.writeFileSync(path.join(nestedSrc, "foo.1.0.0.nupkg"), "nupkg");
      const nestedOutside = path.join(probe, "nested-outside");
      fs.mkdirSync(nestedOutside, { recursive: true });
      const nestedJ = tryJunction(nestedOutside, path.join(nestedSrc, "lib", "escape"));
      if (!nestedJ) {
        expect(() =>
          createStagedHarness("dotnet", {
            nugetPackages: path.join(probe, "nested-cache"),
            copyFileSync: (src, dest) => {
              if (String(dest).endsWith("RoslynHelper.csproj")) {
                fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
                return;
              }
              fs.copyFileSync(src, dest);
            },
          })
        ).toThrow(/symlink\/reparse refused/);
      }
    } finally {
      rmTreeNoFollow(probe);
    }
  });
});

describe("D2 staged-root authority and cleanup", () => {
  function harnessSeams(rm: ReturnType<typeof vi.fn>, lstatImpl?: () => ReturnType<typeof dirStat>): StagedHarnessSeams {
    return {
      tmpdir: () => fakeParent,
      mkdtempSync: () => fakeRoot,
      realpathSync: (abs: string) => abs,
      lstatSync: (() => (lstatImpl ? lstatImpl() : dirStat(1n, 1n))) as unknown as typeof fs.lstatSync,
      mkdirSync: (() => undefined) as unknown as typeof fs.mkdirSync,
      copyFileSync: () => undefined,
      writeFileSync: () => undefined,
      rmSync: rm,
      existsSync: () => false,
      sleep: () => undefined,
    };
  }

  function mintLive(rm: ReturnType<typeof vi.fn> = vi.fn()): StagedHarness {
    const seams = harnessSeams(rm);
    seams.prepareOffline = () => undefined;
    return createStagedHarness("dotnet", seams);
  }

  it("mkdtemp throw means no root and zero remover calls", () => {
    const rm = vi.fn();
    const seams = harnessSeams(rm);
    seams.mkdtempSync = () => {
      throw new Error("mkdtemp boom");
    };
    expect(() => createStagedHarness("dotnet", seams)).toThrow("mkdtemp boom");
    expect(rm).not.toHaveBeenCalled();
  });

  it("first failure after provisional identity runs identity-authorized cleanup", () => {
    const rm = vi.fn();
    const seams = harnessSeams(rm);
    seams.failAfterProvisionalIdentity = () => {
      throw new Error("injected after identity");
    };
    expect(() => createStagedHarness("dotnet", seams)).toThrow("injected after identity");
    expect(rm).toHaveBeenCalledTimes(1);
    expect(rm.mock.calls[0]?.[0]).toBe(fakeRoot);
    expect(rm.mock.calls[0]?.[1]).toEqual({ recursive: true, force: false });
  });

  it("fail-once-remover retries then succeeds", () => {
    let calls = 0;
    const sleeps: number[] = [];
    const rm = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("busy"), { code: "EPERM" });
    });
    const seams = harnessSeams(rm);
    seams.sleep = (ms) => {
      sleeps.push(ms);
    };
    seams.failAfterProvisionalIdentity = () => {
      throw new Error("injected after identity");
    };
    expect(() => createStagedHarness("dotnet", seams)).toThrow("injected after identity");
    expect(rm).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([50]);
  });

  it("message-only EPERM without own code is not retried", () => {
    const rm = vi.fn(() => {
      throw new Error("EPERM, Permission denied: C:\\fake\\oag-roslyn-baseline-TEST");
    });
    const seams = harnessSeams(rm);
    seams.failAfterProvisionalIdentity = () => {
      throw new Error("primary-boom");
    };
    try {
      createStagedHarness("dotnet", seams);
      expect.fail("expected OrderedTransactionFailure");
    } catch (e) {
      expect(e).toBeInstanceOf(OrderedTransactionFailure);
      expect((e as OrderedTransactionFailure).issues).toHaveLength(2);
    }
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("no-op-remover does not claim disappearance", () => {
    const rm = vi.fn();
    const seams = harnessSeams(rm);
    seams.existsSync = () => true;
    seams.failAfterProvisionalIdentity = () => {
      throw new Error("injected after identity");
    };
    try {
      createStagedHarness("dotnet", seams);
      expect.fail("expected aggregate");
    } catch (e) {
      expect(e).toBeInstanceOf(OrderedTransactionFailure);
      expect(String((e as OrderedTransactionFailure).issues[1])).toMatch("still present");
    }
    expect(rm).toHaveBeenCalledTimes(1);
    expect(rm.mock.calls[0]?.[1]).toEqual({ recursive: true, force: false });
  });

  it("replacement occupant is never deleted", () => {
    const rm = vi.fn();
    let phase: "setup" | "cleanup" = "setup";
    const seams = harnessSeams(rm, () => (phase === "setup" ? dirStat(1n, 1n) : dirStat(1n, 99n)));
    seams.failAfterProvisionalIdentity = () => {
      phase = "cleanup";
      throw new Error("injected after identity");
    };
    try {
      createStagedHarness("dotnet", seams);
      expect.fail("expected aggregate");
    } catch (e) {
      expect(e).toBeInstanceOf(OrderedTransactionFailure);
      expect(String((e as OrderedTransactionFailure).issues[1])).toMatch("was replaced");
    }
    expect(rm).not.toHaveBeenCalled();
  });

  it("primary plus cleanup failure is ordered [primary, cleanup]", () => {
    const rm = vi.fn(() => {
      throw new Error("cleanup-boom");
    });
    const seams = harnessSeams(rm);
    seams.existsSync = () => true;
    seams.failAfterAuthority = () => {
      throw new Error("primary-boom");
    };
    try {
      createStagedHarness("dotnet", seams);
      expect.fail("expected OrderedTransactionFailure");
    } catch (e) {
      expect(e).toBeInstanceOf(OrderedTransactionFailure);
      const issues = (e as OrderedTransactionFailure).issues;
      expect(issues).toHaveLength(2);
      expect((issues[0] as Error).message).toBe("primary-boom");
      expect((issues[1] as Error).message).toBe("cleanup-boom");
    }
  });

  it("forged handle, field-copy twin, and flipped public fields cause zero remover calls", () => {
    const rm = vi.fn();
    const handle = mintLive(rm);
    const forged = {
      root: handle.root,
      identity: { ...handle.identity },
      candidateDll: handle.candidateDll,
      cliHome: handle.cliHome,
      packages: handle.packages,
      httpCache: handle.httpCache,
      tmp: handle.tmp,
      logs: handle.logs,
      nugetConfig: handle.nugetConfig,
      localSource: handle.localSource,
      project: handle.project,
      childCloseConfirmed: true,
    };
    const twin = { ...handle, childCloseConfirmed: true };
    expect(() => disposeStagedHarness(forged as StagedHarness, { rmSync: rm, existsSync: () => true })).toThrow(
      CleanupAuthorityError
    );
    expect(() => disposeStagedHarness(twin as StagedHarness, { rmSync: rm, existsSync: () => true })).toThrow(
      CleanupAuthorityError
    );
    expect(() => {
      (handle as { childCloseConfirmed: boolean }).childCloseConfirmed = false;
    }).toThrow();
    expect(rm).not.toHaveBeenCalled();
    disposeStagedHarness(handle, {
      rmSync: rm,
      existsSync: () => false,
      lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    });
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("stale prior-generation handle cannot remove a later mint", () => {
    const rm = vi.fn();
    const first = mintLive(rm);
    disposeStagedHarness(first, {
      rmSync: rm,
      existsSync: () => false,
      lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    });
    expect(rm).toHaveBeenCalledTimes(1);
    const second = mintLive(rm);
    disposeStagedHarness(first, {
      rmSync: rm,
      existsSync: () => false,
      lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    });
    expect(rm).toHaveBeenCalledTimes(1);
    disposeStagedHarness(second, {
      rmSync: rm,
      existsSync: () => false,
      lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    });
    expect(rm).toHaveBeenCalledTimes(2);
  });

  it("successful disposal is idempotent", () => {
    const rm = vi.fn();
    const handle = mintLive(rm);
    const seams = {
      rmSync: rm,
      existsSync: () => false,
      lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    };
    disposeStagedHarness(handle, seams);
    disposeStagedHarness(handle, seams);
    expect(rm).toHaveBeenCalledTimes(1);
  });
});

function parkedClock() {
  return {
    now: () => 0,
    delay: async () => {
      await Promise.resolve();
    },
  };
}

function disposeSeams(rm: ReturnType<typeof vi.fn>) {
  return {
    rmSync: rm,
    existsSync: () => false,
    lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
  };
}

async function startTwoRuns(handle: StagedHarness, childA: ReturnType<typeof fakeChild>, childB: ReturnType<typeof fakeChild>) {
  const clock = parkedClock();
  const kids = [childA, childB];
  let i = 0;
  const spawn = () => kids[i++]!;
  const pA = runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
    now: clock.now,
    delay: clock.delay,
    deadlineMs: 60_000,
    closeDeadlineMs: 5_000,
    spawn,
  });
  const pB = runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
    now: clock.now,
    delay: clock.delay,
    deadlineMs: 60_000,
    closeDeadlineMs: 5_000,
    spawn,
  });
  await Promise.resolve();
  await Promise.resolve();
  return { pA, pB };
}

function emitClose(child: ReturnType<typeof fakeChild>, code: number | null = 0, signal: NodeJS.Signals | null = null) {
  child.stdout.emit("end");
  child.stderr.emit("end");
  child.emit("close", code, signal);
}

describe("A concurrent child-close tokens", () => {
  it("A valid Close with B still open refuses dispose and does not remove", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    const childA = fakeChild();
    const childB = fakeChild();
    const { pA, pB } = await startTwoRuns(handle, childA, childB);
    emitClose(childA, 0, null);
    await expect(pA).rejects.toBeInstanceOf(Error);
    expect(() => disposeStagedHarness(handle, disposeSeams(rm))).toThrow(CloseUnconfirmedError);
    expect(rm).not.toHaveBeenCalled();
    emitClose(childB, 0, null);
    await expect(pB).rejects.toBeInstanceOf(Error);
    disposeStagedHarness(handle, disposeSeams(rm));
    expect(rm).toHaveBeenCalledTimes(1);
    disposeStagedHarness(handle, disposeSeams(rm));
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("A malformed Close with B still open refuses dispose", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    const childA = fakeChild();
    const childB = fakeChild();
    const { pA, pB } = await startTwoRuns(handle, childA, childB);
    emitClose(childA, 1, "SIGTERM");
    await expect(pA).rejects.toBeInstanceOf(Error);
    expect(() => disposeStagedHarness(handle, disposeSeams(rm))).toThrow(CloseUnconfirmedError);
    expect(rm).not.toHaveBeenCalled();
    emitClose(childB, 0, null);
    await expect(pB).rejects.toBeInstanceOf(Error);
    disposeStagedHarness(handle, disposeSeams(rm));
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("duplicate A Close does not settle B", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    const childA = fakeChild();
    const childB = fakeChild();
    const { pA, pB } = await startTwoRuns(handle, childA, childB);
    emitClose(childA, 0, null);
    emitClose(childA, 1, null);
    await expect(pA).rejects.toBeInstanceOf(Error);
    expect(() => disposeStagedHarness(handle, disposeSeams(rm))).toThrow(CloseUnconfirmedError);
    expect(rm).not.toHaveBeenCalled();
    emitClose(childB, 0, null);
    await expect(pB).rejects.toBeInstanceOf(Error);
    disposeStagedHarness(handle, disposeSeams(rm));
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("late Close after A's deadline settles only A", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    const childA = fakeChild();
    const childB = fakeChild();
    const clockA = fakeClock();
    const clockB = parkedClock();
    const kids = [childA, childB];
    let i = 0;
    const spawn = () => kids[i++]!;
    const pA = runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
      now: clockA.now,
      delay: clockA.delay,
      deadlineMs: 100,
      closeDeadlineMs: 50,
      spawn,
    });
    const pB = runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
      now: clockB.now,
      delay: clockB.delay,
      deadlineMs: 60_000,
      closeDeadlineMs: 5_000,
      spawn,
    });
    await expect(pA).rejects.toBeInstanceOf(CloseUnconfirmedError);
    expect(() => disposeStagedHarness(handle, disposeSeams(rm))).toThrow(CloseUnconfirmedError);
    emitClose(childA, 0, null);
    expect(() => disposeStagedHarness(handle, disposeSeams(rm))).toThrow(CloseUnconfirmedError);
    expect(rm).not.toHaveBeenCalled();
    emitClose(childB, 0, null);
    await expect(pB).rejects.toBeInstanceOf(Error);
    disposeStagedHarness(handle, disposeSeams(rm));
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("spawn throw with no acquired child retires only its token", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    await expect(
      runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
        spawn: () => {
          throw new Error("spawn boom");
        },
      })
    ).rejects.toThrow("spawn boom");
    disposeStagedHarness(handle, disposeSeams(rm));
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("child error/timeout without Close remains pending", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    const child = fakeChild();
    const clock = fakeClock();
    await expect(
      runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 100,
        closeDeadlineMs: 50,
        spawn: () => child,
      })
    ).rejects.toBeInstanceOf(CloseUnconfirmedError);
    expect(() => disposeStagedHarness(handle, disposeSeams(rm))).toThrow(CloseUnconfirmedError);
    expect(rm).not.toHaveBeenCalled();
  });

  it("disposed/stale handle cannot start a child", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    disposeStagedHarness(handle, disposeSeams(rm));
    let spawned = 0;
    await expect(
      runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
        spawn: () => {
          spawned += 1;
          return fakeChild();
        },
      })
    ).rejects.toBeInstanceOf(CleanupAuthorityError);
    expect(spawned).toBe(0);
  });

  it("simultaneous settlement does not create a transient deletion window", async () => {
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    const childA = fakeChild();
    const childB = fakeChild();
    const { pA, pB } = await startTwoRuns(handle, childA, childB);
    emitClose(childA, 0, null);
    emitClose(childB, 0, null);
    await Promise.allSettled([pA, pB]);
    disposeStagedHarness(handle, disposeSeams(rm));
    expect(rm).toHaveBeenCalledTimes(1);
  });
});

describe("E1 isolated child lifecycle", () => {
  const env = { PATH: "C:\\dotnet" };

  it("spawn throw does not terminate and does not confirm close", async () => {
    const clock = fakeClock();
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 100,
        closeDeadlineMs: 50,
        spawn: () => {
          throw new Error("spawn boom");
        },
      },
    });
    expect(facts.closed).toBe(false);
    expect(facts.terminateCount).toBe(0);
    expect(facts.contradiction).toBe("spawn throw");
    expect(facts.acquired).toBe(false);
  });

  it("spawn error without close is unconfirmed after terminate-once", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 100,
        closeDeadlineMs: 50,
        spawn: () => {
          queueMicrotask(() => child.emit("error", new Error("spawn error")));
          return child;
        },
      },
    });
    expect(facts.closed).toBe(false);
    expect(facts.terminateCount).toBe(1);
    expect(child.killed).toBe(1);
    expect(facts.spawnError).toBeInstanceOf(Error);
  });

  it("hang times out, terminates once, and refuses unconfirmed close", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 100,
        closeDeadlineMs: 50,
        spawn: () => child,
      },
    });
    expect(facts.timedOut).toBe(true);
    expect(facts.closed).toBe(false);
    expect(facts.terminateCount).toBe(1);
    expect(child.killed).toBe(1);
  });

  it("stdout overflow terminates once and retains at most cap+1", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    let killed = 0;
    child.kill = () => {
      killed += 1;
      queueMicrotask(() => {
        child.stdout.emit("end");
        child.stderr.emit("end");
        child.emit("close", 1, null);
      });
      return true;
    };
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 1000,
        closeDeadlineMs: 50,
        stdoutCap: 8,
        stderrCap: 8,
        spawn: () => {
          queueMicrotask(() => child.stdout.emit("data", Buffer.alloc(32, 65)));
          return child;
        },
      },
    });
    expect(facts.overflow).toBe(true);
    expect(facts.stdout.length).toBe(9);
    expect(facts.terminateCount).toBe(1);
    expect(killed).toBe(1);
    expect(facts.closed).toBe(true);
  });

  it("stderr overflow terminates once", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    let killed = 0;
    child.kill = () => {
      killed += 1;
      queueMicrotask(() => {
        child.stdout.emit("end");
        child.stderr.emit("end");
        child.emit("close", 1, null);
      });
      return true;
    };
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 1000,
        closeDeadlineMs: 50,
        stdoutCap: 8,
        stderrCap: 4,
        spawn: () => {
          queueMicrotask(() => child.stderr.emit("data", Buffer.alloc(16, 66)));
          return child;
        },
      },
    });
    expect(facts.overflow).toBe(true);
    expect(facts.stderr.length).toBe(5);
    expect(killed).toBe(1);
  });

  it("stream error terminates once", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    let killed = 0;
    child.kill = () => {
      killed += 1;
      queueMicrotask(() => {
        child.stdout.emit("end");
        child.stderr.emit("end");
        child.emit("close", 1, null);
      });
      return true;
    };
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 1000,
        closeDeadlineMs: 50,
        spawn: () => {
          queueMicrotask(() => child.stdout.emit("error", new Error("stdout broke")));
          return child;
        },
      },
    });
    expect(facts.streamError).toBe("stdout stream error");
    expect(killed).toBe(1);
    expect(facts.terminateCount).toBe(1);
  });

  it("timeout kill-once then late real Close still fails as timeout", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    let killed = 0;
    child.kill = () => {
      killed += 1;
      queueMicrotask(() => {
        child.stdout.emit("end");
        child.stderr.emit("end");
        child.emit("close", 0, null);
      });
      return true;
    };
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 100,
        closeDeadlineMs: 50,
        spawn: () => child,
      },
    });
    expect(facts.timedOut).toBe(true);
    expect(facts.closed).toBe(true);
    expect(killed).toBe(1);
    expect(facts.code).toBe(0);
  });

  it("mixed close tuple is a contradiction", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 1000,
        closeDeadlineMs: 50,
        spawn: () => {
          queueMicrotask(() => {
            child.stdout.emit("end");
            child.stderr.emit("end");
            child.emit("close", 1, "SIGTERM");
          });
          return child;
        },
      },
    });
    expect(facts.closed).toBe(true);
    expect(facts.contradiction).toBe("invalid close tuple");
  });

  it("close-unconfirmed dispose refuses to remove the staged root", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    await expect(
      runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 100,
        closeDeadlineMs: 50,
        spawn: () => child,
      })
    ).rejects.toBeInstanceOf(CloseUnconfirmedError);
    expect(() =>
      disposeStagedHarness(handle, {
        rmSync: rm,
        existsSync: () => true,
        lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
      })
    ).toThrow(CloseUnconfirmedError);
    expect(rm).not.toHaveBeenCalled();
  });

  it("late real Close after unconfirmed makes dispose retry eligible without rewriting the primary failure", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    const first = runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
      now: clock.now,
      delay: clock.delay,
      deadlineMs: 100,
      closeDeadlineMs: 50,
      spawn: () => child,
    });
    await expect(first).rejects.toBeInstanceOf(CloseUnconfirmedError);
    expect(() =>
      disposeStagedHarness(handle, {
        rmSync: rm,
        existsSync: () => true,
        lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
      })
    ).toThrow(CloseUnconfirmedError);
    child.stdout.emit("end");
    child.stderr.emit("end");
    child.emit("close", 0, null);
    disposeStagedHarness(handle, {
      rmSync: rm,
      existsSync: () => false,
      lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    });
    expect(rm).toHaveBeenCalledTimes(1);
    await expect(first).rejects.toBeInstanceOf(CloseUnconfirmedError);
  });

  it("late malformed Close is cleanup-only and never becomes a baseline success", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    const rm = vi.fn();
    const { handle } = mintLiveHarness(rm);
    await expect(
      runIsolatedBaseline(handle, "dotnet", "C:\\fx", "fixture-next-app", {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 100,
        closeDeadlineMs: 50,
        spawn: () => child,
      })
    ).rejects.toBeInstanceOf(CloseUnconfirmedError);
    child.emit("close", 1, "SIGTERM");
    disposeStagedHarness(handle, {
      rmSync: rm,
      existsSync: () => false,
      lstatSync: (() => dirStat(1n, 1n)) as unknown as typeof fs.lstatSync,
    });
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("duplicate Close is immutable", async () => {
    const child = fakeChild();
    const clock = fakeClock();
    queueMicrotask(() => {
      child.stdout.emit("end");
      child.stderr.emit("end");
      child.emit("close", 0, null);
      child.emit("close", 1, null);
    });
    const facts = await runIsolatedChild({
      command: "node",
      args: [],
      cwd: "C:\\fake",
      env,
      seams: {
        now: clock.now,
        delay: clock.delay,
        deadlineMs: 1000,
        closeDeadlineMs: 50,
        spawn: () => child,
      },
    });
    expect(facts.closed).toBe(true);
    expect(facts.code).toBe(0);
    expect(facts.contradiction).toBe("duplicate close");
  });

  it("lying Buffer/Uint8Array accessors execute zero times and revoked proxies are hostile", async () => {
    const clock = fakeClock();
    const envLocal = { PATH: "C:\\dotnet" };

    async function runWithChunk(chunk: unknown, which: "stdout" | "stderr", afterClose = false) {
      const child = fakeChild();
      let killed = 0;
      child.kill = () => {
        killed += 1;
        queueMicrotask(() => {
          child.stdout.emit("end");
          child.stderr.emit("end");
          child.emit("close", 1, null);
        });
        return true;
      };
      const facts = runIsolatedChild({
        command: "node",
        args: [],
        cwd: "C:\\fake",
        env: envLocal,
        seams: {
          now: clock.now,
          delay: clock.delay,
          deadlineMs: 1000,
          closeDeadlineMs: 50,
          stdoutCap: 8,
          stderrCap: 8,
          spawn: () => {
            queueMicrotask(() => {
              if (afterClose) {
                child.stdout.emit("end");
                child.stderr.emit("end");
                child.emit("close", 0, null);
                (which === "stdout" ? child.stdout : child.stderr).emit("data", chunk);
                return;
              }
              (which === "stdout" ? child.stdout : child.stderr).emit("data", chunk);
            });
            return child;
          },
        },
      });
      return { facts: await facts, killed };
    }

    const buf = Buffer.from("abcdefghijklmnop");
    let lengthReads = 0;
    Object.defineProperty(buf, "length", {
      configurable: true,
      get() {
        lengthReads += 1;
        return 1;
      },
    });
    const u8 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    let byteLengthReads = 0;
    Object.defineProperty(u8, "byteLength", {
      configurable: true,
      get() {
        byteLengthReads += 1;
        return 1;
      },
    });
    const stdoutBuf = await runWithChunk(buf, "stdout");
    expect(stdoutBuf.facts.overflow || stdoutBuf.facts.stdout.length <= 9).toBe(true);
    expect(lengthReads).toBe(0);
    const stderrU8 = await runWithChunk(u8, "stderr");
    expect(stderrU8.facts.overflow || stderrU8.facts.stderr.length <= 9).toBe(true);
    expect(byteLengthReads).toBe(0);

    let traps = 0;
    const proxy = new Proxy(new Uint8Array([1, 2, 3]), {
      get(_t, prop) {
        traps += 1;
        throw new Error(`trap ${String(prop)}`);
      },
    });
    const proxied = await runWithChunk(proxy, "stdout");
    expect(proxied.facts.contradiction).toBe("hostile stdout chunk");
    expect(traps).toBe(0);
    expect(proxied.killed).toBe(1);

    const revocable = Proxy.revocable(new Uint8Array([1, 2, 3, 4]), {});
    revocable.revoke();
    const revoked = await runWithChunk(revocable.proxy, "stderr");
    expect(revoked.facts.contradiction).toBe("hostile stderr chunk");
    expect(revoked.killed).toBe(1);

    const post = await runWithChunk(revocable.proxy, "stdout", true);
    expect(post.facts.closed).toBe(true);
    expect(post.facts.contradiction).toBe("output after Close");
  });
});

describe("E2 exact framing and schema", () => {
  it("accepts exactly one JSON frame terminated by LF", () => {
    const parsed = parseChildBaseline(frameOf(sampleBaseline()), "fixture-next-app");
    expect(parsed.ok).toBe(true);
    expect(parsed.fixture).toBe("fixture-next-app");
    expect(parsed.totalMs).toBe(1);
  });

  it("rejects malformed UTF-8", () => {
    expect(() => decodeExactJsonLfFrame(Buffer.from([0x7b, 0xff, 0x0a]))).toThrow("fatal UTF-8");
  });

  it("rejects missing LF", () => {
    expect(() => decodeExactJsonLfFrame(Buffer.from('{"ok":true}', "utf8"))).toThrow("missing final LF");
  });

  it("rejects CRLF", () => {
    expect(() => decodeExactJsonLfFrame(Buffer.from('{"ok":true}\r\n', "utf8"))).toThrow("contains CR");
  });

  it("rejects prefix line", () => {
    expect(() => decodeExactJsonLfFrame(Buffer.from("noise\n{\"ok\":true}\n", "utf8"))).toThrow(
      "exactly one JSON frame"
    );
  });

  it("rejects suffix bytes after LF", () => {
    expect(() => decodeExactJsonLfFrame(Buffer.from('{"ok":true}\nX', "utf8"))).toThrow("suffix bytes after LF");
  });

  it("rejects extra line", () => {
    expect(() => decodeExactJsonLfFrame(Buffer.from("{}\n{}\n", "utf8"))).toThrow("exactly one JSON frame");
  });

  it("rejects surrounding whitespace", () => {
    expect(() => decodeExactJsonLfFrame(Buffer.from(' {"ok":true}\n', "utf8"))).toThrow("surrounding whitespace");
  });

  it("rejects accessor payload", () => {
    const obj = JSON.parse(JSON.stringify(sampleBaseline())) as object;
    Object.defineProperty(obj, "totalMs", {
      get: () => 1,
      enumerable: true,
      configurable: true,
    });
    expect(() => validateChildBaseline(obj, "fixture-next-app")).toThrow("accessor");
  });

  it("rejects a proxy payload", () => {
    const target = JSON.parse(JSON.stringify(sampleBaseline())) as object;
    const proxy = new Proxy(target, {
      get() {
        throw new Error("proxy get");
      },
      ownKeys() {
        throw new Error("proxy ownKeys");
      },
    });
    expect(() => validateChildBaseline(proxy, "fixture-next-app")).toThrow("proxy refused");
  });

  it("rejects wrong fixture", () => {
    expect(() => parseChildBaseline(frameOf(sampleBaseline()), "fixture-csharp-media-player")).toThrow(
      "fixture mismatch"
    );
  });

  it("rejects missing nested keys", () => {
    const raw = sampleBaseline();
    (raw.baseline as { version?: string }).version = undefined;
    delete (raw.baseline as { version?: string }).version;
    expect(() => parseChildBaseline(frameOf(raw), "fixture-next-app")).toThrow("key set invalid");
  });

  it("rejects unknown stage ids", () => {
    expect(() => parseChildBaseline(frameOf(sampleBaseline({ stageIds: ["not_a_stage"] })), "fixture-next-app")).toThrow(
      "unknown stage id"
    );
  });

  it("rejects non-finite numeric domains", () => {
    expect(() => parseChildBaseline(frameOf(sampleBaseline({ totalMs: Number.NaN })), "fixture-next-app")).toThrow(
      "finite number"
    );
    expect(() => parseChildBaseline(frameOf(sampleBaseline({ totalMs: Infinity })), "fixture-next-app")).toThrow(
      "finite number"
    );
    const raw = sampleBaseline();
    (raw.baseline as { pathQualityPassRate: number }).pathQualityPassRate = 1.5;
    expect(() => parseChildBaseline(frameOf(raw), "fixture-next-app")).toThrow("out of bounds");
  });

  it("rejects oversized output strings", () => {
    expect(() =>
      parseChildBaseline(frameOf(sampleBaseline({ fixture: "x".repeat(300) })), "x".repeat(300))
    ).toThrow("exceeds");
  });

  it("formatChildFailure does not invoke hostile toString or getters", () => {
    const traps: string[] = [];
    const hostile = new Proxy(
      {},
      {
        get(_t, prop) {
          traps.push(`get:${String(prop)}`);
          throw new Error("get");
        },
        getOwnPropertyDescriptor() {
          traps.push("desc");
          return undefined;
        },
      }
    );
    expect(formatChildFailure(hostile)).toBe("failed: proxy");
    const getter = {};
    Object.defineProperty(getter, "message", {
      get: () => {
        traps.push("message");
        return "nope";
      },
    });
    Object.defineProperty(getter, "toString", {
      value: () => {
        traps.push("toString");
        return "nope";
      },
    });
    expect(formatChildFailure(getter)).toBe("failed");
    expect(traps.filter((t) => t === "message" || t === "toString")).toEqual([]);
  });
});

describe("R01-R12 / T01-T14 cache-pin continuity and staged-root authority", () => {
  function createDiskPackage(
    cacheRoot: string,
    id: string,
    version: string,
    nuspecBody = `<id>${id}</id><version>${version}</version><dependencies><group targetFramework="net8.0" /></dependencies>`,
    extraFiles: Record<string, string> = {}
  ): void {
    const pkgDir = path.join(cacheRoot, id.toLowerCase(), version);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, `${id.toLowerCase()}.nuspec`),
      `<?xml version="1.0"?><package><metadata>${nuspecBody}</metadata></package>`
    );
    fs.writeFileSync(path.join(pkgDir, `${id.toLowerCase()}.${version}.nupkg`), `PK...${id}.${version}`);
    for (const [relPath, content] of Object.entries(extraFiles)) {
      const full = path.join(pkgDir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
  }

  interface TestTempDirHandle {
    dir: string;
    identity: NodeIdentity;
  }

  function createIdentityBoundTempDir(prefix: string): TestTempDirHandle {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const identity = captureDirIdentity(dir, `test temp dir ${prefix}`);
    return { dir, identity };
  }

  interface RemovalSeams {
    lstatSync?: typeof fs.lstatSync;
    rmSync?: typeof fs.rmSync;
    sleep?: (ms: number) => void;
    maxAttempts?: number;
  }

  const RETRYABLE_RM_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EAGAIN"]);

  function removeExactIdentityBoundDir(
    handle: TestTempDirHandle,
    seams: RemovalSeams = {}
  ): void {
    const lstat = seams.lstatSync ?? fs.lstatSync;
    const rm = seams.rmSync ?? fs.rmSync;
    const sleep = seams.sleep ?? sleepSync;
    const maxAttempts = seams.maxAttempts ?? 10;

    if (!path.isAbsolute(handle.dir)) {
      throw new Error("removal path must be absolute");
    }

    // 1. Initial check: is it already absent?
    let initialStat: fs.BigIntStats;
    try {
      initialStat = lstat(handle.dir, { bigint: true });
    } catch (e) {
      const code = extractErrnoCode(e);
      if (code === "ENOENT") {
        return; // Missing is success only when lstat produces own-data-property ENOENT
      }
      throw e;
    }

    // Validate root before removal
    if (initialStat.isSymbolicLink()) {
      throw new Error("removal refused: target is a symlink/reparse");
    }
    if (!initialStat.isDirectory()) {
      throw new Error("removal refused: target is not a directory");
    }
    if (
      initialStat.dev.toString() !== handle.identity.dev ||
      initialStat.ino.toString() !== handle.identity.ino
    ) {
      throw new Error(
        `removal refused: identity mismatch (expected dev=${handle.identity.dev},ino=${handle.identity.ino} got dev=${initialStat.dev},ino=${initialStat.ino})`
      );
    }

    // 2. Removal loop with bounded retry for retryable codes
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        let retryStat: fs.BigIntStats;
        try {
          retryStat = lstat(handle.dir, { bigint: true });
        } catch (e) {
          const code = extractErrnoCode(e);
          if (code === "ENOENT") return;
          throw e;
        }
        if (
          retryStat.isSymbolicLink() ||
          !retryStat.isDirectory() ||
          retryStat.dev.toString() !== handle.identity.dev ||
          retryStat.ino.toString() !== handle.identity.ino
        ) {
          throw new Error("removal retry refused: identity mismatch or kind change");
        }
      }

      try {
        rm(handle.dir, { recursive: true, force: false });
      } catch (e) {
        lastError = e;
        const code = extractErrnoCode(e);
        if (!code || !RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts) {
          throw e;
        }
        sleep(25);
        continue;
      }

      // 3. Confirm absence after rm call
      try {
        lstat(handle.dir, { bigint: true });
        // If lstat succeeded, it means root was NOT removed!
        throw new Error("removal failed: root still present after removal attempt");
      } catch (postErr) {
        const code = extractErrnoCode(postErr);
        if (code === "ENOENT") {
          return; // Confirmed absent
        }
        throw postErr;
      }
    }

    throw lastError ?? new Error(`removal of ${handle.dir} exhausted ${maxAttempts} attempts`);
  }

  function removeIdentityBoundTempDir(
    handle: TestTempDirHandle,
    seams: RemovalSeams = {}
  ): void {
    removeExactIdentityBoundDir(handle, seams);
  }

  interface RenameRestorationStep {
    label: string;
    sourceParkedPath: string;
    targetOriginalPath: string;
    expectedSourceIdentity: NodeIdentity;
    expectedTargetParentIdentity: NodeIdentity;
  }

  interface RestorationSeams {
    lstatSync?: typeof fs.lstatSync;
    renameSync?: typeof fs.renameSync;
    sleep?: (ms: number) => void;
    maxAttempts?: number;
  }

  const RETRYABLE_RESTORE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EAGAIN"]);

  function restoreSingleExactRename(
    step: RenameRestorationStep,
    seams: RestorationSeams = {}
  ): void {
    const lstat = seams.lstatSync ?? fs.lstatSync;
    const rename = seams.renameSync ?? fs.renameSync;
    const sleep = seams.sleep ?? sleepSync;
    const maxAttempts = seams.maxAttempts ?? 10;

    if (!path.isAbsolute(step.sourceParkedPath)) {
      throw new Error(`restoration source path must be absolute: ${step.sourceParkedPath}`);
    }
    if (!path.isAbsolute(step.targetOriginalPath)) {
      throw new Error(`restoration target path must be absolute: ${step.targetOriginalPath}`);
    }

    const normSource = path.resolve(step.sourceParkedPath);
    const normTarget = path.resolve(step.targetOriginalPath);
    if (normSource === normTarget) {
      throw new Error(`restoration source and target paths must be distinct: ${step.sourceParkedPath}`);
    }

    const sourceParentPath = path.dirname(normSource);
    const targetParentPath = path.dirname(normTarget);
    if (sourceParentPath !== targetParentPath) {
      throw new Error(
        `restoration source and target must share the same direct parent: sourceParent=${sourceParentPath} targetParent=${targetParentPath}`
      );
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // 1. Revalidate exact source identity at parked path
      let srcStat: fs.BigIntStats;
      try {
        srcStat = lstat(step.sourceParkedPath, { bigint: true });
      } catch (e) {
        throw new Error(`restoration source ${step.label} (${step.sourceParkedPath}) missing or inaccessible`);
      }
      if (srcStat.isSymbolicLink()) {
        throw new Error(`restoration source ${step.label} is a symlink/reparse`);
      }
      if (!srcStat.isDirectory()) {
        throw new Error(`restoration source ${step.label} is not a directory`);
      }
      if (
        srcStat.dev.toString() !== step.expectedSourceIdentity.dev ||
        srcStat.ino.toString() !== step.expectedSourceIdentity.ino
      ) {
        throw new Error(
          `restoration source ${step.label} identity mismatch: expected dev=${step.expectedSourceIdentity.dev},ino=${step.expectedSourceIdentity.ino} got dev=${srcStat.dev},ino=${srcStat.ino}`
        );
      }

      // 2. Revalidate exact common target parent identity
      let parentStat: fs.BigIntStats;
      try {
        parentStat = lstat(targetParentPath, { bigint: true });
      } catch (e) {
        throw new Error(`restoration target parent ${step.label} (${targetParentPath}) missing or inaccessible`);
      }
      if (parentStat.isSymbolicLink()) {
        throw new Error(`restoration target parent ${step.label} is a symlink/reparse`);
      }
      if (!parentStat.isDirectory()) {
        throw new Error(`restoration target parent ${step.label} is not a directory`);
      }
      if (
        parentStat.dev.toString() !== step.expectedTargetParentIdentity.dev ||
        parentStat.ino.toString() !== step.expectedTargetParentIdentity.ino
      ) {
        throw new Error(
          `restoration target parent ${step.label} identity mismatch: expected dev=${step.expectedTargetParentIdentity.dev},ino=${step.expectedTargetParentIdentity.ino} got dev=${parentStat.dev},ino=${parentStat.ino}`
        );
      }

      // 3. Revalidate target original path is ABSENT before rename
      try {
        lstat(step.targetOriginalPath, { bigint: true });
        // If lstat succeeded, target is occupied!
        throw new Error(`restoration target ${step.label} (${step.targetOriginalPath}) is already occupied`);
      } catch (targetErr) {
        const code = extractErrnoCode(targetErr);
        if (code !== "ENOENT") {
          throw targetErr;
        }
      }

      // 4. Attempt rename
      try {
        rename(step.sourceParkedPath, step.targetOriginalPath);
        const restoredStat = lstat(step.targetOriginalPath, { bigint: true });
        if (restoredStat.isSymbolicLink()) {
          throw new Error(`restored target ${step.label} is a symlink/reparse`);
        }
        if (!restoredStat.isDirectory()) {
          throw new Error(`restored target ${step.label} is not a directory`);
        }
        if (
          restoredStat.dev.toString() !== step.expectedSourceIdentity.dev ||
          restoredStat.ino.toString() !== step.expectedSourceIdentity.ino
        ) {
          throw new Error(`restoration post-rename identity mismatch for ${step.label}`);
        }
        return;
      } catch (e) {
        lastError = e;
        const code = extractErrnoCode(e);
        if (!code || !RETRYABLE_RESTORE_CODES.has(code) || attempt === maxAttempts) {
          throw e;
        }
        sleep(25);
      }
    }
    throw lastError ?? new Error(`restoration of ${step.label} exhausted ${maxAttempts} attempts`);
  }

  function restoreExactRenamesReverse(
    steps: RenameRestorationStep[],
    seams: RestorationSeams = {}
  ): void {
    const errors: unknown[] = [];
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i];
      try {
        restoreSingleExactRename(step, seams);
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    } else if (errors.length > 1) {
      throw new OrderedTransactionFailure("restoration exact renames", errors);
    }
  }

  it("restoration helper: successful reverse restoration", () => {
    const handle = createIdentityBoundTempDir("oag-rh-succ-");
    try {
      const d1 = path.join(handle.dir, "d1");
      const d2 = path.join(handle.dir, "d2");
      fs.mkdirSync(d1);
      fs.mkdirSync(d2);
      fs.writeFileSync(path.join(d1, "f1.txt"), "f1");
      fs.writeFileSync(path.join(d2, "f2.txt"), "f2");

      const d1Id = captureDirIdentity(d1, "d1");
      const d2Id = captureDirIdentity(d2, "d2");

      const d1Parked = path.join(handle.dir, "d1.parked");
      const d2Parked = path.join(handle.dir, "d2.parked");

      fs.renameSync(d1, d1Parked);
      fs.renameSync(d2, d2Parked);

      const step1: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };
      const step2: RenameRestorationStep = {
        label: "d2",
        sourceParkedPath: d2Parked,
        targetOriginalPath: d2,
        expectedSourceIdentity: d2Id,
        expectedTargetParentIdentity: handle.identity,
      };

      restoreExactRenamesReverse([step1, step2]);

      expect(fs.existsSync(d1)).toBe(true);
      expect(fs.existsSync(d2)).toBe(true);
      expect(fs.existsSync(d1Parked)).toBe(false);
      expect(fs.existsSync(d2Parked)).toBe(false);
      expect(fs.readFileSync(path.join(d1, "f1.txt"), "utf8")).toBe("f1");
      expect(fs.readFileSync(path.join(d2, "f2.txt"), "utf8")).toBe("f2");
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: own data-property retryable code: retry then success", () => {
    const handle = createIdentityBoundTempDir("oag-rh-retry-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      let attempts = 0;
      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      restoreSingleExactRename(step, {
        renameSync: (src, dest) => {
          attempts += 1;
          if (attempts < 3) {
            const err = Object.assign(new Error("busy"), { code: "EBUSY" });
            throw err;
          }
          return fs.renameSync(src, dest);
        },
        sleep: () => {},
        maxAttempts: 5,
      });

      expect(attempts).toBe(3);
      expect(fs.existsSync(d1)).toBe(true);
      expect(fs.existsSync(d1Parked)).toBe(false);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: getter-only code: zero getter reads, one attempt", () => {
    const handle = createIdentityBoundTempDir("oag-rh-getter-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      let getterReads = 0;
      let renameAttempts = 0;
      const hostileErr = new Error("getter hostile");
      Object.defineProperty(hostileErr, "code", {
        get() {
          getterReads += 1;
          return "EBUSY";
        },
        configurable: true,
        enumerable: true,
      });

      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let thrownErr: any = null;
      try {
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameAttempts += 1;
            throw hostileErr;
          },
          sleep: () => {},
          maxAttempts: 5,
        });
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBe(hostileErr);
      expect(getterReads).toBe(0);
      expect(renameAttempts).toBe(1);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: inherited retryable code: one attempt", () => {
    const handle = createIdentityBoundTempDir("oag-rh-inherited-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      const proto = { code: "EBUSY" };
      const inheritedErr = Object.create(proto);
      inheritedErr.message = "inherited busy";

      let renameAttempts = 0;
      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let thrownErr: any = null;
      try {
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameAttempts += 1;
            throw inheritedErr;
          },
          sleep: () => {},
          maxAttempts: 5,
        });
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBe(inheritedErr);
      expect(renameAttempts).toBe(1);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: transparent proxy error: zero traps, one attempt", () => {
    const handle = createIdentityBoundTempDir("oag-rh-proxy-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      let trapCalls = 0;
      const baseErr = Object.assign(new Error("proxy error"), { code: "EBUSY" });
      const proxyErr = new Proxy(baseErr, {
        get(t, p, r) {
          if (p === "code") trapCalls += 1;
          return Reflect.get(t, p, r);
        },
        getOwnPropertyDescriptor(t, p) {
          if (p === "code") trapCalls += 1;
          return Reflect.getOwnPropertyDescriptor(t, p);
        },
      });

      let renameAttempts = 0;
      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let thrownErr: any = null;
      try {
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameAttempts += 1;
            throw proxyErr;
          },
          sleep: () => {},
          maxAttempts: 5,
        });
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBe(proxyErr);
      expect(trapCalls).toBe(0);
      expect(renameAttempts).toBe(1);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: revoked proxy error: no raw TypeError, one attempt", () => {
    const handle = createIdentityBoundTempDir("oag-rh-revoked-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      const { proxy, revoke } = Proxy.revocable(new Error("revoked"), {});
      revoke();

      let renameAttempts = 0;
      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let thrownErr: any = null;
      try {
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameAttempts += 1;
            throw proxy;
          },
          sleep: () => {},
          maxAttempts: 5,
        });
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBe(proxy);
      expect(renameAttempts).toBe(1);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: source file-kind refusal: zero rename calls", () => {
    const handle = createIdentityBoundTempDir("oag-rh-src-file-");
    try {
      const fileParked = path.join(handle.dir, "file.parked");
      fs.writeFileSync(fileParked, "not a directory");
      const fakeId: NodeIdentity = { dev: "1", ino: "2", kind: "directory" };

      const step: RenameRestorationStep = {
        label: "fileParked",
        sourceParkedPath: fileParked,
        targetOriginalPath: path.join(handle.dir, "restoredDir"),
        expectedSourceIdentity: fakeId,
        expectedTargetParentIdentity: handle.identity,
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/not a directory/);

      expect(renameCalled).toBe(false);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: target-parent non-directory refusal: zero rename calls", () => {
    const handle = createIdentityBoundTempDir("oag-rh-parent-file-");
    try {
      const fakeParentFile = path.join(handle.dir, "parentFile.txt");
      fs.writeFileSync(fakeParentFile, "file parent");
      const fakeId: NodeIdentity = { dev: "1", ino: "2", kind: "directory" };

      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: path.join(fakeParentFile, "d1.parked"),
        targetOriginalPath: path.join(fakeParentFile, "d1"),
        expectedSourceIdentity: fakeId,
        expectedTargetParentIdentity: fakeId,
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          lstatSync: (p, opts) => {
            if (path.resolve(String(p)) === path.resolve(fakeParentFile)) {
              return fs.lstatSync(p, opts as any);
            }
            return {
              isSymbolicLink: () => false,
              isDirectory: () => true,
              dev: 1n,
              ino: 2n,
            } as any;
          },
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/target parent.*is not a directory/);

      expect(renameCalled).toBe(false);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: relative source refusal: zero rename calls", () => {
    const handle = createIdentityBoundTempDir("oag-rh-rel-src-");
    try {
      const fakeId: NodeIdentity = { dev: "1", ino: "2", kind: "directory" };
      const step: RenameRestorationStep = {
        label: "relSrc",
        sourceParkedPath: "relative/source.parked",
        targetOriginalPath: path.join(handle.dir, "target"),
        expectedSourceIdentity: fakeId,
        expectedTargetParentIdentity: handle.identity,
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/must be absolute/);

      expect(renameCalled).toBe(false);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: relative target refusal: zero rename calls", () => {
    const handle = createIdentityBoundTempDir("oag-rh-rel-tgt-");
    try {
      const fakeId: NodeIdentity = { dev: "1", ino: "2", kind: "directory" };
      const step: RenameRestorationStep = {
        label: "relTgt",
        sourceParkedPath: path.join(handle.dir, "source.parked"),
        targetOriginalPath: "relative/target",
        expectedSourceIdentity: fakeId,
        expectedTargetParentIdentity: handle.identity,
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/must be absolute/);

      expect(renameCalled).toBe(false);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: occupied target refusal with occupant bytes/identity unchanged", () => {
    const handle = createIdentityBoundTempDir("oag-rh-occupied-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      // Precreate occupant at d1 target
      const occupantFile = path.join(d1, "occupant.txt");
      fs.mkdirSync(d1);
      fs.writeFileSync(occupantFile, "OCCUPANT_SENTINEL_BYTES");
      const occupantId = captureDirIdentity(d1, "occupantDir");

      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/already occupied/);

      expect(renameCalled).toBe(false);
      expect(fs.readFileSync(occupantFile, "utf8")).toBe("OCCUPANT_SENTINEL_BYTES");
      assertDirIdentity(occupantId, d1, "occupantDir unchanged");
      assertDirIdentity(d1Id, d1Parked, "d1Parked unchanged");

      // Clean up occupant and parked dir before temp dir removal
      removeExactIdentityBoundDir({ dir: d1, identity: occupantId });
      removeExactIdentityBoundDir({ dir: d1Parked, identity: d1Id });
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: post-rename kind/identity validation", () => {
    const handle = createIdentityBoundTempDir("oag-rh-post-val-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: (src, dest) => {
            fs.renameSync(src, dest);
            // Replace restored directory with a file of different identity
            fs.rmdirSync(dest);
            fs.writeFileSync(dest, "turned into file");
          },
        })
      ).toThrow(/restored target.*is not a directory|post-rename identity mismatch/);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: exact-root removal success plus confirmed absence", () => {
    const handle = createIdentityBoundTempDir("oag-rm-succ-");
    const testDir = path.join(handle.dir, "subDir");
    fs.mkdirSync(testDir);
    fs.writeFileSync(path.join(testDir, "test.txt"), "hello");
    const subHandle: TestTempDirHandle = {
      dir: testDir,
      identity: captureDirIdentity(testDir, "subDir"),
    };

    removeExactIdentityBoundDir(subHandle);
    expect(fs.existsSync(testDir)).toBe(false);

    // Repeated removal of confirmed-absent dir succeeds idempotently
    expect(() => removeExactIdentityBoundDir(subHandle)).not.toThrow();

    removeIdentityBoundTempDir(handle);
  });

  it("restoration helper: replacement-root removal refusal with zero remover calls", () => {
    const handle = createIdentityBoundTempDir("oag-rm-replace-refuse-");
    try {
      const subDir = path.join(handle.dir, "targetRoot");
      fs.mkdirSync(subDir);
      const originalId = captureDirIdentity(subDir, "originalRoot");

      // Keep the original alive so its inode cannot be reused for the replacement.
      fs.renameSync(subDir, path.join(handle.dir, "originalRoot"));
      fs.mkdirSync(subDir);
      const replacementId = captureDirIdentity(subDir, "replacementRoot");
      expect(replacementId).not.toEqual(originalId);

      let rmCalled = false;
      expect(() =>
        removeExactIdentityBoundDir(
          { dir: subDir, identity: originalId },
          {
            rmSync: () => {
              rmCalled = true;
            },
          }
        )
      ).toThrow(/identity mismatch/);

      expect(rmCalled).toBe(false);

      // Clean up replacement using replacement identity
      removeExactIdentityBoundDir({ dir: subDir, identity: replacementId });
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: retryable removal failure then success", () => {
    const handle = createIdentityBoundTempDir("oag-rm-retry-");
    try {
      const subDir = path.join(handle.dir, "subDir");
      fs.mkdirSync(subDir);
      const subId = captureDirIdentity(subDir, "subDir");

      let rmAttempts = 0;
      removeExactIdentityBoundDir(
        { dir: subDir, identity: subId },
        {
          rmSync: (p, opts) => {
            rmAttempts += 1;
            if (rmAttempts < 3) {
              const err = Object.assign(new Error("busy"), { code: "EBUSY" });
              throw err;
            }
            return fs.rmSync(p, opts);
          },
          sleep: () => {},
          maxAttempts: 5,
        }
      );

      expect(rmAttempts).toBe(3);
      expect(fs.existsSync(subDir)).toBe(false);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: non-retryable removal failure: one attempt", () => {
    const handle = createIdentityBoundTempDir("oag-rm-nonretry-");
    try {
      const subDir = path.join(handle.dir, "subDir");
      fs.mkdirSync(subDir);
      const subId = captureDirIdentity(subDir, "subDir");

      let rmAttempts = 0;
      let thrownErr: any = null;
      try {
        removeExactIdentityBoundDir(
          { dir: subDir, identity: subId },
          {
            rmSync: (() => {
              rmAttempts += 1;
              const err = Object.assign(new Error("inval"), { code: "EINVAL" });
              throw err;
            }) as any,
            sleep: () => {},
            maxAttempts: 5,
          }
        );
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBeDefined();
      expect(extractErrnoCode(thrownErr)).toBe("EINVAL");
      expect(rmAttempts).toBe(1);

      removeExactIdentityBoundDir({ dir: subDir, identity: subId });
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: no-op removal/still-present root throws", () => {
    const handle = createIdentityBoundTempDir("oag-rm-noop-");
    try {
      const subDir = path.join(handle.dir, "subDir");
      fs.mkdirSync(subDir);
      const subId = captureDirIdentity(subDir, "subDir");

      let thrownErr: any = null;
      try {
        removeExactIdentityBoundDir(
          { dir: subDir, identity: subId },
          {
            rmSync: () => {}, // No-op remover
            sleep: () => {},
            maxAttempts: 2,
          }
        );
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBeDefined();
      expect(String(thrownErr)).toMatch(/still present after removal attempt/);

      removeExactIdentityBoundDir({ dir: subDir, identity: subId });
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: uninspectable removal error is not treated as ENOENT", () => {
    const fakeHandle: TestTempDirHandle = {
      dir: path.join(os.tmpdir(), "oag-fake-uninspectable-dir"),
      identity: { dev: "1", ino: "2", kind: "directory" },
    };

    const hostileErr = new Error("uninspectable lstat error");
    Object.defineProperty(hostileErr, "code", {
      get() {
        return "ENOENT";
      },
    });

    let thrownErr: any = null;
    try {
      removeExactIdentityBoundDir(fakeHandle, {
        lstatSync: () => {
          throw hostileErr;
        },
      });
    } catch (e) {
      thrownErr = e;
    }

    expect(thrownErr).toBe(hostileErr);
  });

  it("restoration helper: non-retryable failure: one attempt", () => {
    const handle = createIdentityBoundTempDir("oag-rh-nonretry-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      let attempts = 0;
      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let thrownErr: any = null;
      try {
        restoreSingleExactRename(step, {
          renameSync: () => {
            attempts += 1;
            const err: any = new Error("inval");
            err.code = "EINVAL";
            throw err;
          },
          sleep: () => {},
          maxAttempts: 5,
        });
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBeDefined();
      expect(extractErrnoCode(thrownErr)).toBe("EINVAL");
      expect(attempts).toBe(1);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: partial progress followed by exhaustion", () => {
    const handle = createIdentityBoundTempDir("oag-rh-partial-");
    try {
      const d1 = path.join(handle.dir, "d1");
      const d2 = path.join(handle.dir, "d2");
      fs.mkdirSync(d1);
      fs.mkdirSync(d2);
      const d1Id = captureDirIdentity(d1, "d1");
      const d2Id = captureDirIdentity(d2, "d2");
      const d1Parked = path.join(handle.dir, "d1.parked");
      const d2Parked = path.join(handle.dir, "d2.parked");
      fs.renameSync(d1, d1Parked);
      fs.renameSync(d2, d2Parked);

      const step1: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };
      const step2: RenameRestorationStep = {
        label: "d2",
        sourceParkedPath: d2Parked,
        targetOriginalPath: d2,
        expectedSourceIdentity: d2Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let d1Attempts = 0;
      let thrownErr: any = null;
      try {
        restoreExactRenamesReverse([step1, step2], {
          renameSync: (src, dest) => {
            if (String(src).includes("d1")) {
              d1Attempts += 1;
              const err = Object.assign(new Error("perm"), { code: "EPERM" });
              throw err;
            }
            return fs.renameSync(src, dest);
          },
          sleep: () => {},
          maxAttempts: 3,
        });
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBeDefined();
      expect(extractErrnoCode(thrownErr)).toBe("EPERM");
      expect(d1Attempts).toBe(3);
      expect(fs.existsSync(d2)).toBe(true);
      expect(fs.existsSync(d2Parked)).toBe(false);
      expect(fs.existsSync(d1Parked)).toBe(true);

      // Clean up remaining parked dir
      removeExactIdentityBoundDir({ dir: d1Parked, identity: d1Id });
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: replacement source refusal", () => {
    const handle = createIdentityBoundTempDir("oag-rh-src-refuse-");
    try {
      const d1 = path.join(handle.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      fs.renameSync(d1Parked, path.join(handle.dir, "originalParked"));
      fs.mkdirSync(d1Parked);
      const newParkedId = captureDirIdentity(d1Parked, "replacementParked");
      expect(newParkedId).not.toEqual(d1Id);

      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/identity mismatch/);

      expect(renameCalled).toBe(false);

      removeExactIdentityBoundDir({ dir: d1Parked, identity: newParkedId });
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("restoration helper: replacement destination-parent refusal", () => {
    const handle1 = createIdentityBoundTempDir("oag-rh-parent-refuse1-");
    const handle2 = createIdentityBoundTempDir("oag-rh-parent-refuse2-");
    try {
      const d1 = path.join(handle1.dir, "d1");
      fs.mkdirSync(d1);
      const d1Id = captureDirIdentity(d1, "d1");
      const d1Parked = path.join(handle1.dir, "d1.parked");
      fs.renameSync(d1, d1Parked);

      const step: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle2.identity, // Identity mismatch against handle1
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/target parent.*identity mismatch/);

      expect(renameCalled).toBe(false);
      removeExactIdentityBoundDir({ dir: d1Parked, identity: d1Id });
    } finally {
      removeIdentityBoundTempDir(handle1);
      removeIdentityBoundTempDir(handle2);
    }
  });

  it("restoration helper: cross-parent source refusal with zero rename calls and identities preserved", () => {
    const parentA = createIdentityBoundTempDir("oag-rh-cross-parent-a-");
    const parentB = createIdentityBoundTempDir("oag-rh-cross-parent-b-");
    try {
      const srcParked = path.join(parentA.dir, "source.parked");
      fs.mkdirSync(srcParked);
      const srcId = captureDirIdentity(srcParked, "srcParked");

      const tgtOriginal = path.join(parentB.dir, "target");

      const step: RenameRestorationStep = {
        label: "crossParent",
        sourceParkedPath: srcParked,
        targetOriginalPath: tgtOriginal,
        expectedSourceIdentity: srcId,
        expectedTargetParentIdentity: parentB.identity,
      };

      let renameCalled = false;
      expect(() =>
        restoreSingleExactRename(step, {
          renameSync: () => {
            renameCalled = true;
          },
        })
      ).toThrow(/must share the same direct parent/);

      expect(renameCalled).toBe(false);
      expect(fs.existsSync(srcParked)).toBe(true);
      assertDirIdentity(srcId, srcParked, "source identity unchanged under parent A");
      expect(fs.existsSync(tgtOriginal)).toBe(false);

      removeExactIdentityBoundDir({ dir: srcParked, identity: srcId });
    } finally {
      removeIdentityBoundTempDir(parentA);
      removeIdentityBoundTempDir(parentB);
    }
  });

  it("restoration helper: ordered restoration plus cleanup failure preservation", () => {
    const handle = createIdentityBoundTempDir("oag-rh-ordered-preservation-");
    try {
      const d1 = path.join(handle.dir, "d1");
      const d2 = path.join(handle.dir, "d2");
      fs.mkdirSync(d1);
      fs.mkdirSync(d2);
      const d1Id = captureDirIdentity(d1, "d1");
      const d2Id = captureDirIdentity(d2, "d2");
      const d1Parked = path.join(handle.dir, "d1.parked");
      const d2Parked = path.join(handle.dir, "d2.parked");
      fs.renameSync(d1, d1Parked);
      fs.renameSync(d2, d2Parked);

      const step1: RenameRestorationStep = {
        label: "d1",
        sourceParkedPath: d1Parked,
        targetOriginalPath: d1,
        expectedSourceIdentity: d1Id,
        expectedTargetParentIdentity: handle.identity,
      };
      const step2: RenameRestorationStep = {
        label: "d2",
        sourceParkedPath: d2Parked,
        targetOriginalPath: d2,
        expectedSourceIdentity: d2Id,
        expectedTargetParentIdentity: handle.identity,
      };

      let thrownErr: any = null;
      try {
        restoreExactRenamesReverse([step1, step2], {
          renameSync: (src) => {
            if (String(src).includes("d2")) throw new Error("d2-restore-failure");
            throw new Error("d1-restore-failure");
          },
        });
      } catch (e) {
        thrownErr = e;
      }

      expect(thrownErr).toBeInstanceOf(OrderedTransactionFailure);
      const issues = (thrownErr as OrderedTransactionFailure).issues;
      expect(issues).toHaveLength(2);
      expect((issues[0] as Error).message).toBe("d2-restore-failure");
      expect((issues[1] as Error).message).toBe("d1-restore-failure");

      // Now successfully restore both
      restoreExactRenamesReverse([step1, step2]);
      expect(fs.existsSync(d1)).toBe(true);
      expect(fs.existsSync(d2)).toBe(true);
    } finally {
      removeIdentityBoundTempDir(handle);
    }
  });

  it("T01: exact cache-root swap at zero-arg boundary fails before replacement reads and cleans up genuine root safely", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t01-");
    try {
      const cacheA = path.join(parentHandle.dir, "cache-a");
      const cacheB = path.join(parentHandle.dir, "cache-b");
      createDiskPackage(cacheA, "Foo", "1.0.0");
      createDiskPackage(cacheB, "Foo", "1.0.0");
      const cacheAId = captureDirIdentity(cacheA, "cacheA");
      const cacheBId = captureDirIdentity(cacheB, "cacheB");

      let replacementReadCount = 0;
      let swapped = false;
      const parked = path.join(parentHandle.dir, "cache-parked");

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cacheA,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          openSync: ((p: any, flags: any, mode: any) => {
            if (swapped && String(p).includes("cache-a")) {
              replacementReadCount += 1;
            }
            return fs.openSync(p, flags, mode);
          }) as unknown as typeof fs.openSync,
          afterDiscoveryBeforeSeed: () => {
            swapped = true;
            fs.renameSync(cacheA, parked);
            fs.renameSync(cacheB, cacheA);
          },
        })
      ).toThrow(/object at .* was replaced/);

      expect(replacementReadCount).toBe(0);

      const step1: RenameRestorationStep = {
        label: "cacheA",
        sourceParkedPath: parked,
        targetOriginalPath: cacheA,
        expectedSourceIdentity: cacheAId,
        expectedTargetParentIdentity: parentHandle.identity,
      };
      const step2: RenameRestorationStep = {
        label: "cacheB",
        sourceParkedPath: cacheA,
        targetOriginalPath: cacheB,
        expectedSourceIdentity: cacheBId,
        expectedTargetParentIdentity: parentHandle.identity,
      };
      restoreExactRenamesReverse([step1, step2]);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T02: replaced selected version directory fails before replacement bytes with identity restoration", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t02-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");
      const verDir = path.join(cache, "foo", "1.0.0");
      const verDirId = captureDirIdentity(verDir, "verDir");
      const fooDirId = captureDirIdentity(path.dirname(verDir), "fooDir");
      const verParked = path.join(cache, "foo", "1.0.0.parked");
      let replacementVerDirId: NodeIdentity | undefined;

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            fs.renameSync(verDir, verParked);
            createDiskPackage(cache, "Foo", "1.0.0");
            replacementVerDirId = captureDirIdentity(verDir, "replacementVerDir");
          },
        })
      ).toThrow(/object.*was replaced/);

      if (replacementVerDirId) {
        removeExactIdentityBoundDir({ dir: verDir, identity: replacementVerDirId });
      }
      restoreSingleExactRename({
        label: "verDir",
        sourceParkedPath: verParked,
        targetOriginalPath: verDir,
        expectedSourceIdentity: verDirId,
        expectedTargetParentIdentity: fooDirId,
      });
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T03: replace nuspec with same id/version but changed content fails by continuity", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t03-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");
      const nuspecPath = path.join(cache, "foo", "1.0.0", "foo.nuspec");
      const originalNuspec = fs.readFileSync(nuspecPath, "utf8");

      // Replace with same byte length but modified content
      const modifiedNuspec = originalNuspec.replace("net8.0", "net7.0");
      expect(modifiedNuspec.length).toBe(originalNuspec.length);

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            fs.writeFileSync(nuspecPath, modifiedNuspec);
          },
        })
      ).toThrow(/hash mismatch/i);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T04: replace nupkg fails before replacement bytes are written", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t04-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");
      const nupkgPath = path.join(cache, "foo", "1.0.0", "foo.1.0.0.nupkg");
      const originalNupkg = fs.readFileSync(nupkgPath);

      // Replace with same byte length but different bytes
      const modifiedNupkg = Buffer.from(originalNupkg);
      modifiedNupkg[0] = modifiedNupkg[0]! ^ 0xff;

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            fs.writeFileSync(nupkgPath, modifiedNupkg);
          },
        })
      ).toThrow(/hash/i);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T05: replace an ordinary nested package file fails by manifest hash check", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t05-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0", undefined, {
        "lib/net8.0/nested.txt": "genuine nested file content",
      });
      const nestedPath = path.join(cache, "foo", "1.0.0", "lib", "net8.0", "nested.txt");
      const original = fs.readFileSync(nestedPath, "utf8");
      const tampered = original.replace("genuine", "corrupt");
      expect(tampered.length).toBe(original.length);

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            fs.writeFileSync(nestedPath, tampered);
          },
        })
      ).toThrow(/hash/i);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T06: injected short readSync loop successfully reads full file", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t06-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");
      let shortReadCount = 0;

      const staged = createStagedHarness("dotnet", {
        tmpdir: () => parentHandle.dir,
        nugetPackages: cache,
        copyFileSync: (src, dest) => {
          if (String(dest).endsWith("RoslynHelper.csproj")) {
            fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
            return;
          }
          fs.copyFileSync(src, dest);
        },
        readSync: ((fd: number, buf: Buffer, offset: number, length: number, pos: number) => {
          const chunk = Math.min(Number(length), 2);
          const r = fs.readSync(fd, buf, offset, chunk, pos);
          if (r > 0) shortReadCount += 1;
          return r;
        }) as unknown as typeof fs.readSync,
        execFileSync: () => Buffer.from(""),
        existsSync: (p) => {
          if (String(p).endsWith("RoslynHelper.dll")) return true;
          return fs.existsSync(p);
        },
      });

      expect(shortReadCount).toBeGreaterThan(5);
      disposeStagedHarness(staged);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T07: early EOF, extra growth, and post-read fstat mutation fail with ordered errors", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t07-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          readSync: (() => 0) as unknown as typeof fs.readSync,
        })
      ).toThrow(/unexpected early EOF/);

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          readSync: ((fd: number, buf: Buffer, offset: number, length: number, pos: number) => {
            if (Number(length) === 1) return 1;
            return fs.readSync(fd, buf, offset, length, pos);
          }) as unknown as typeof fs.readSync,
        })
      ).toThrow(/extra byte after expected size/);

      let statCalls = 0;
      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          fstatSync: ((fd: number, opts: any) => {
            const st = fs.fstatSync(fd, opts);
            statCalls += 1;
            if (statCalls === 2) {
              return {
                ...st,
                size: (st.size as bigint) + 10n,
                isSymbolicLink: () => false,
                isFile: () => true,
                isDirectory: () => false,
              };
            }
            return st;
          }) as unknown as typeof fs.fstatSync,
        })
      ).toThrow(/replaced\/mutated during read/);

      try {
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          readSync: (() => {
            throw new Error("read-failure");
          }) as unknown as typeof fs.readSync,
          closeSync: (() => {
            throw new Error("close-failure");
          }) as unknown as typeof fs.closeSync,
        });
        expect.fail("expected OrderedTransactionFailure");
      } catch (e) {
        expect(e).toBeInstanceOf(OrderedTransactionFailure);
      }
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T08: staged-root replacement lifecycle refuses replacement, preserves primary and cleanup failure, leaves replacement intact, and test cleans up genuine root", () => {
    const testParentHandle = createIdentityBoundTempDir("oag-t08-parent-");
    let capturedRoot: string | undefined;
    let stagedIdentity: NodeIdentity | undefined;
    let replacementIdentity: NodeIdentity | undefined;
    const parkedRoot = path.join(testParentHandle.dir, "genuine.parked");

    try {
      const customMkdtemp = (prefix: string) => {
        const r = fs.mkdtempSync(prefix);
        capturedRoot = r;
        stagedIdentity = captureDirIdentity(r, "stagedRoot");
        return r;
      };

      const cache = path.join(testParentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      try {
        createStagedHarness("dotnet", {
          tmpdir: () => testParentHandle.dir,
          mkdtempSync: customMkdtemp,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            if (!capturedRoot) throw new Error("capturedRoot missing");
            fs.renameSync(capturedRoot, parkedRoot);
            fs.mkdirSync(capturedRoot);
            replacementIdentity = captureDirIdentity(capturedRoot, "replacementRoot");
          },
        });
        expect.fail("expected OrderedTransactionFailure");
      } catch (e) {
        expect(e).toBeInstanceOf(OrderedTransactionFailure);
        const issues = (e as OrderedTransactionFailure).issues;
        expect(issues.length).toBeGreaterThanOrEqual(2);
        expect(String(issues[0])).toMatch(/was replaced/);
        expect(String(issues[1])).toMatch(/was replaced/);
      }

      if (capturedRoot && fs.existsSync(capturedRoot)) {
        const replacementFiles = fs.readdirSync(capturedRoot);
        expect(replacementFiles).toEqual([]);
      }
    } finally {
      if (capturedRoot && fs.existsSync(capturedRoot) && replacementIdentity) {
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: replacementIdentity });
      }
      if (fs.existsSync(parkedRoot) && capturedRoot && stagedIdentity) {
        restoreSingleExactRename({
          label: "stagedRoot",
          sourceParkedPath: parkedRoot,
          targetOriginalPath: capturedRoot,
          expectedSourceIdentity: stagedIdentity,
          expectedTargetParentIdentity: testParentHandle.identity,
        });
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: stagedIdentity });
      }
      removeIdentityBoundTempDir(testParentHandle);
    }
  });

  it("T09: canonical realpath change after planning fails before seed writes", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t09-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");
      let phase: "planning" | "seed" = "planning";

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          realpathSync: (abs) => {
            if (phase === "seed" && String(abs).includes("oag-roslyn-baseline-")) {
              return path.join(parentHandle.dir, "escaped");
            }
            return fs.realpathSync(abs);
          },
          afterDiscoveryBeforeSeed: () => {
            phase = "seed";
          },
        })
      ).toThrow(/escaped|replaced/);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T10: seed-boundary primary plus injected cleanup failure preserves exact [primary, cleanup]", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t10-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      try {
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            throw new Error("primary-seed-boundary-error");
          },
          rmSync: () => {
            throw new Error("cleanup-failure");
          },
        });
        expect.fail("expected OrderedTransactionFailure");
      } catch (e) {
        expect(e).toBeInstanceOf(OrderedTransactionFailure);
        const issues = (e as OrderedTransactionFailure).issues;
        expect(issues).toHaveLength(2);
        expect((issues[0] as Error).message).toBe("primary-seed-boundary-error");
        expect((issues[1] as Error).message).toBe("cleanup-failure");
      }
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T11: afterDiscoveryBeforeSeed receives zero args and this === undefined, and original seam mutations are ignored", () => {
    const parentHandle = createIdentityBoundTempDir("oag-t11-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      let seamArgs: any[] = [];
      let seamThis: any = "NOT_UNDEFINED";

      const seams: StagedHarnessSeams = {
        tmpdir: () => parentHandle.dir,
        nugetPackages: cache,
        copyFileSync: (src, dest) => {
          if (String(dest).endsWith("RoslynHelper.csproj")) {
            fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
            return;
          }
          fs.copyFileSync(src, dest);
        },
        afterDiscoveryBeforeSeed: function () {
          seamThis = this;
          seamArgs = Array.from(arguments);
          seams.openSync = () => {
            throw new Error("mutated-openSync");
          };
        },
        execFileSync: () => Buffer.from(""),
        existsSync: (p) => {
          if (String(p).endsWith("RoslynHelper.dll")) return true;
          return fs.existsSync(p);
        },
      };

      const staged = createStagedHarness("dotnet", seams);
      expect(seamArgs).toEqual([]);
      expect(seamThis).toBeUndefined();
      disposeStagedHarness(staged);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("T12: proxy, accessor, and unknown-key seams fail before tmpdir/mkdtemp", () => {
    let tmpdirCalled = false;

    const proxySeams = new Proxy(
      {},
      {
        get() {
          throw new Error("proxy trap");
        },
      }
    );
    expect(() => createStagedHarness("dotnet", proxySeams as any)).toThrow(/proxy refused/);

    const accessorSeams = {
      get tmpdir() {
        tmpdirCalled = true;
        return () => "C:\\fake";
      },
    };
    expect(() => createStagedHarness("dotnet", accessorSeams as any)).toThrow(/accessor property.*refused/);
    expect(tmpdirCalled).toBe(false);

    const unknownKeySeams = {
      unknownKey: 123,
      tmpdir: () => {
        tmpdirCalled = true;
        return "C:\\fake";
      },
    };
    expect(() => createStagedHarness("dotnet", unknownKeySeams as any)).toThrow(/unknown key unknownKey/);
    expect(tmpdirCalled).toBe(false);

    const hostileSlotSeams = {
      openSync: "not a function" as any,
    };
    expect(() => createStagedHarness("dotnet", hostileSlotSeams as any)).toThrow(/openSync must be a function/);
  });

  it("provisional authority: realpath throw during canonical pinning cleans up genuine root and leaves rootExists false", () => {
    const parentHandle = createIdentityBoundTempDir("oag-probe-a-");
    let capturedRoot: string | undefined;
    try {
      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          mkdtempSync: (prefix) => {
            const r = fs.mkdtempSync(prefix);
            capturedRoot = r;
            return r;
          },
          realpathSync: (abs) => {
            if (capturedRoot && path.resolve(abs) === path.resolve(capturedRoot)) {
              throw new Error("probe realpath failure");
            }
            return fs.realpathSync(abs);
          },
        })
      ).toThrow("probe realpath failure");

      expect(capturedRoot).toBeDefined();
      expect(fs.existsSync(capturedRoot!)).toBe(false);
    } finally {
      if (capturedRoot && fs.existsSync(capturedRoot)) {
        const orphanedId = captureDirIdentity(capturedRoot, "orphanedRoot");
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: orphanedId });
      }
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("deep immutability: pinDirectoryRoot and captureDirIdentity return deeply frozen structures", () => {
    const parentHandle = createIdentityBoundTempDir("oag-freeze-");
    try {
      const id = captureDirIdentity(parentHandle.dir, "freeze test");
      expect(Object.isFrozen(id)).toBe(true);

      const pin = pinDirectoryRoot(parentHandle.dir, "freeze test", {
        lstatSync: fs.lstatSync,
        realpathSync: fs.realpathSync,
      });
      expect(Object.isFrozen(pin)).toBe(true);
      expect(Object.isFrozen(pin.identity)).toBe(true);

      expect(() => {
        (pin as any).abs = "mutated";
      }).toThrow();
      expect(() => {
        (pin.identity as any).dev = "mutated";
      }).toThrow();
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("continuity: same-content nuspec replacement with different inode fails identity check", () => {
    const parentHandle = createIdentityBoundTempDir("oag-nuspec-id-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");
      const nuspecPath = path.join(cache, "foo", "1.0.0", "foo.nuspec");
      const originalContent = fs.readFileSync(nuspecPath, "utf8");

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            const original = path.join(parentHandle.dir, "original.nuspec");
            fs.renameSync(nuspecPath, original);
            fs.writeFileSync(nuspecPath, originalContent, { flag: "wx" });
            expect(fs.statSync(nuspecPath, { bigint: true }).ino).not.toBe(fs.statSync(original, { bigint: true }).ino);
          },
        })
      ).toThrow(/object.*was replaced|identity differs/);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("directory continuity: replaced empty source directory fails before seed writes", () => {
    const parentHandle = createIdentityBoundTempDir("oag-dir-empty-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0", undefined, {
        "content/empty.txt": "some file",
      });
      const emptyDir = path.join(cache, "foo", "1.0.0", "empty-dir");
      fs.mkdirSync(emptyDir);
      const emptyDirId = captureDirIdentity(emptyDir, "emptyDir");
      const pkgDirId = captureDirIdentity(path.dirname(emptyDir), "pkgDir");

      const parked = path.join(cache, "foo", "1.0.0", "empty-dir.parked");
      let replacementEmptyDirId: NodeIdentity | undefined;

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            fs.renameSync(emptyDir, parked);
            fs.mkdirSync(emptyDir);
            replacementEmptyDirId = captureDirIdentity(emptyDir, "replacementEmptyDir");
          },
        })
      ).toThrow(/object.*was replaced|canonical realpath changed/);

      if (replacementEmptyDirId) {
        removeExactIdentityBoundDir({ dir: emptyDir, identity: replacementEmptyDirId });
      }
      restoreSingleExactRename({
        label: "emptyDir",
        sourceParkedPath: parked,
        targetOriginalPath: emptyDir,
        expectedSourceIdentity: emptyDirId,
        expectedTargetParentIdentity: pkgDirId,
      });
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("directory continuity: replaced nested source directory fails before seed writes", () => {
    const parentHandle = createIdentityBoundTempDir("oag-dir-nested-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0", undefined, {
        "lib/net8.0/nested.txt": "nested content",
      });
      const nestedDir = path.join(cache, "foo", "1.0.0", "lib", "net8.0");
      const nestedDirId = captureDirIdentity(nestedDir, "nestedDir");
      const libDirId = captureDirIdentity(path.dirname(nestedDir), "libDir");
      const parked = path.join(cache, "foo", "1.0.0", "lib", "net8.0.parked");
      let replacementNestedDirId: NodeIdentity | undefined;

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            fs.renameSync(nestedDir, parked);
            fs.mkdirSync(nestedDir);
            replacementNestedDirId = captureDirIdentity(nestedDir, "replacementNestedDir");
            fs.writeFileSync(path.join(nestedDir, "nested.txt"), "nested content");
          },
        })
      ).toThrow(/object.*was replaced|canonical realpath changed/);

      if (replacementNestedDirId) {
        removeExactIdentityBoundDir({ dir: nestedDir, identity: replacementNestedDirId });
      }
      restoreSingleExactRename({
        label: "nestedDir",
        sourceParkedPath: parked,
        targetOriginalPath: nestedDir,
        expectedSourceIdentity: nestedDirId,
        expectedTargetParentIdentity: libDirId,
      });
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("source authority: source canonical realpath change fails before seed writes", () => {
    const parentHandle = createIdentityBoundTempDir("oag-src-realpath-");
    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");
      let phase: "plan" | "seed" = "plan";

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          realpathSync: (abs) => {
            if (phase === "seed" && String(abs).includes("foo.nuspec")) {
              return path.join(parentHandle.dir, "escaped.nuspec");
            }
            return fs.realpathSync(abs);
          },
          afterDiscoveryBeforeSeed: () => {
            phase = "seed";
          },
        })
      ).toThrow(/escaped|canonical realpath changed/);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("source authority: cache/version replacement during descriptor read fails in postReadRevalidate", () => {
    const parentHandle = createIdentityBoundTempDir("oag-src-swap-read-");
    try {
      const cacheA = path.join(parentHandle.dir, "cache-a");
      const cacheB = path.join(parentHandle.dir, "cache-b");
      createDiskPackage(cacheA, "Foo", "1.0.0");
      createDiskPackage(cacheB, "Foo", "1.0.0");
      const cacheAId = captureDirIdentity(cacheA, "cacheA");
      const cacheBId = captureDirIdentity(cacheB, "cacheB");
      const parked = path.join(parentHandle.dir, "cache-parked");

      let readTriggered = false;

      expect(() =>
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cacheA,
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          readSync: ((fd: number, buf: Buffer, offset: number, length: number, pos: number) => {
            const r = fs.readSync(fd, buf, offset, length, pos);
            if (!readTriggered) {
              readTriggered = true;
              fs.renameSync(cacheA, parked);
              fs.renameSync(cacheB, cacheA);
            }
            return r;
          }) as unknown as typeof fs.readSync,
        })
      ).toThrow(/object.*was replaced/);

      const step1: RenameRestorationStep = {
        label: "cacheA",
        sourceParkedPath: parked,
        targetOriginalPath: cacheA,
        expectedSourceIdentity: cacheAId,
        expectedTargetParentIdentity: parentHandle.identity,
      };
      const step2: RenameRestorationStep = {
        label: "cacheB",
        sourceParkedPath: cacheA,
        targetOriginalPath: cacheB,
        expectedSourceIdentity: cacheBId,
        expectedTargetParentIdentity: parentHandle.identity,
      };
      restoreExactRenamesReverse([step1, step2]);
    } finally {
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("destination prewrite: staged-root swap during source read yields 0 unauthorized writes, preserves replacement, and safely cleans genuine root", () => {
    const parentHandle = createIdentityBoundTempDir("oag-dest-prewrite-");
    let capturedRoot: string | undefined;
    let stagedIdentity: NodeIdentity | undefined;
    let replacementIdentity: NodeIdentity | undefined;
    const parkedRoot = path.join(parentHandle.dir, "genuine-staged.parked");
    let swapped = false;
    let unauthorizedWrites = 0;

    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      try {
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          mkdtempSync: (prefix) => {
            const r = fs.mkdtempSync(prefix);
            capturedRoot = r;
            stagedIdentity = captureDirIdentity(r, "stagedRoot");
            return r;
          },
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          openSync: ((filePath: string, flags: string, mode: number) => {
            if (String(filePath).endsWith("foo.nuspec") && capturedRoot && !swapped) {
              swapped = true;
              fs.renameSync(capturedRoot, parkedRoot);
              fs.mkdirSync(capturedRoot);
              replacementIdentity = captureDirIdentity(capturedRoot, "replacementRoot");
            }
            return fs.openSync(filePath, flags, mode);
          }) as unknown as typeof fs.openSync,
          writeFileSync: ((filePath: string, data: any, options: any) => {
            if (swapped && capturedRoot && String(filePath).startsWith(capturedRoot)) {
              unauthorizedWrites += 1;
            }
            return fs.writeFileSync(filePath, data, options);
          }) as unknown as typeof fs.writeFileSync,
        });
        expect.fail("expected OrderedTransactionFailure");
      } catch (e) {
        expect(e).toBeInstanceOf(OrderedTransactionFailure);
      }

      expect(swapped).toBe(true);
      expect(unauthorizedWrites).toBe(0);

      // Replacement occupant preserved
      if (capturedRoot && fs.existsSync(capturedRoot)) {
        const files = fs.readdirSync(capturedRoot);
        expect(files).toEqual([]);
      }
    } finally {
      if (capturedRoot && fs.existsSync(capturedRoot) && replacementIdentity) {
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: replacementIdentity });
      }
      if (fs.existsSync(parkedRoot) && capturedRoot && stagedIdentity) {
        restoreSingleExactRename({
          label: "stagedRoot",
          sourceParkedPath: parkedRoot,
          targetOriginalPath: capturedRoot,
          expectedSourceIdentity: stagedIdentity,
          expectedTargetParentIdentity: parentHandle.identity,
        });
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: stagedIdentity });
      }
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("destination mutation: package destination existsSync hook is never invoked, swap count is 0, unauthorized write count is 0", () => {
    const parentHandle = createIdentityBoundTempDir("oag-dest-pkg-no-exists-");
    let capturedRoot: string | undefined;
    let capturedRootId: NodeIdentity | undefined;
    const parkedRoot = path.join(parentHandle.dir, "genuine-staged.parked");
    let hookInvoked = 0;
    let swapCount = 0;
    let unauthorizedWrites = 0;
    let exactTargetWriteAttempts = 0;

    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      const staged = createStagedHarness("dotnet", {
        tmpdir: () => parentHandle.dir,
        nugetPackages: cache,
        mkdtempSync: (prefix) => {
          const r = fs.mkdtempSync(prefix);
          capturedRoot = r;
          capturedRootId = captureDirIdentity(r, "stagedRoot");
          return r;
        },
        copyFileSync: (src, dest) => {
          if (String(dest).endsWith("RoslynHelper.csproj")) {
            fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
            return;
          }
          fs.copyFileSync(src, dest);
        },
        existsSync: (p) => {
          if (capturedRoot) {
            const exactNuspec = path.resolve(path.join(capturedRoot, "nuget-packages", "foo", "1.0.0", "foo.nuspec"));
            if (path.resolve(String(p)) === exactNuspec) {
              hookInvoked += 1;
              swapCount += 1;
              fs.renameSync(capturedRoot, parkedRoot);
              fs.mkdirSync(capturedRoot, { recursive: true });
              fs.mkdirSync(path.dirname(String(p)), { recursive: true });
              return false;
            }
          }
          if (String(p).endsWith("RoslynHelper.dll")) return true;
          return fs.existsSync(p);
        },
        execFileSync: () => Buffer.from(""),
        writeFileSync: ((filePath: string, data: any, options: any) => {
          if (capturedRoot) {
            const exactNuspec = path.resolve(path.join(capturedRoot, "nuget-packages", "foo", "1.0.0", "foo.nuspec"));
            if (path.resolve(String(filePath)) === exactNuspec) {
              exactTargetWriteAttempts += 1;
              const flag = typeof options === "string" ? options : options?.flag;
              expect(flag).toBe("wx");
            }
          }
          if (swapCount > 0 && capturedRoot && String(filePath).startsWith(capturedRoot)) {
            unauthorizedWrites += 1;
          }
          return fs.writeFileSync(filePath, data, options);
        }) as unknown as typeof fs.writeFileSync,
      });

      expect(hookInvoked).toBe(0);
      expect(exactTargetWriteAttempts).toBe(1);
      expect(swapCount).toBe(0);
      expect(unauthorizedWrites).toBe(0);
      disposeStagedHarness(staged);
    } finally {
      if (capturedRoot && fs.existsSync(capturedRoot) && capturedRootId) {
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: capturedRootId });
      }
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("destination mutation: localSource destination existsSync hook is never invoked, swap count is 0, unauthorized write count is 0", () => {
    const parentHandle = createIdentityBoundTempDir("oag-dest-local-no-exists-");
    let capturedRoot: string | undefined;
    let capturedRootId: NodeIdentity | undefined;
    const parkedRoot = path.join(parentHandle.dir, "genuine-staged.parked");
    let hookInvoked = 0;
    let swapCount = 0;
    let unauthorizedWrites = 0;
    let exactTargetWriteAttempts = 0;

    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      const staged = createStagedHarness("dotnet", {
        tmpdir: () => parentHandle.dir,
        nugetPackages: cache,
        mkdtempSync: (prefix) => {
          const r = fs.mkdtempSync(prefix);
          capturedRoot = r;
          capturedRootId = captureDirIdentity(r, "stagedRoot");
          return r;
        },
        copyFileSync: (src, dest) => {
          if (String(dest).endsWith("RoslynHelper.csproj")) {
            fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
            return;
          }
          fs.copyFileSync(src, dest);
        },
        existsSync: (p) => {
          if (capturedRoot) {
            const exactLocalDest = path.resolve(path.join(capturedRoot, "nuget-source", "foo.1.0.0.nupkg"));
            if (path.resolve(String(p)) === exactLocalDest) {
              hookInvoked += 1;
              swapCount += 1;
              fs.renameSync(capturedRoot, parkedRoot);
              fs.mkdirSync(capturedRoot, { recursive: true });
              fs.mkdirSync(path.dirname(String(p)), { recursive: true });
              return false;
            }
          }
          if (String(p).endsWith("RoslynHelper.dll")) return true;
          return fs.existsSync(p);
        },
        execFileSync: () => Buffer.from(""),
        writeFileSync: ((filePath: string, data: any, options: any) => {
          if (capturedRoot) {
            const exactLocalDest = path.resolve(path.join(capturedRoot, "nuget-source", "foo.1.0.0.nupkg"));
            if (path.resolve(String(filePath)) === exactLocalDest) {
              exactTargetWriteAttempts += 1;
              const flag = typeof options === "string" ? options : options?.flag;
              expect(flag).toBe("wx");
            }
          }
          if (swapCount > 0 && capturedRoot && String(filePath).startsWith(capturedRoot)) {
            unauthorizedWrites += 1;
          }
          return fs.writeFileSync(filePath, data, options);
        }) as unknown as typeof fs.writeFileSync,
      });

      expect(hookInvoked).toBe(0);
      expect(exactTargetWriteAttempts).toBe(1);
      expect(swapCount).toBe(0);
      expect(unauthorizedWrites).toBe(0);
      disposeStagedHarness(staged);
    } finally {
      if (capturedRoot && fs.existsSync(capturedRoot) && capturedRootId) {
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: capturedRootId });
      }
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("destination mutation: pre-existing package destination fails with wx without overwrite or byte mutation", () => {
    const parentHandle = createIdentityBoundTempDir("oag-dest-pkg-exists-");
    let capturedRoot: string | undefined;
    let capturedRootId: NodeIdentity | undefined;
    const preExistingContent = "PRE_EXISTING_DO_NOT_OVERWRITE_PACKAGE_NUSPEC";
    let writeAttempts = 0;
    let capturedExistingBytesAfterReject: string | undefined;
    let successfulWrites = 0;
    let buildExecuted = false;
    let thrownError: any = null;

    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      try {
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          mkdtempSync: (prefix) => {
            const r = fs.mkdtempSync(prefix);
            capturedRoot = r;
            capturedRootId = captureDirIdentity(r, "stagedRoot");
            return r;
          },
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            if (capturedRoot) {
              const destNuspec = path.join(capturedRoot, "nuget-packages", "foo", "1.0.0", "foo.nuspec");
              fs.mkdirSync(path.dirname(destNuspec), { recursive: true });
              fs.writeFileSync(destNuspec, preExistingContent);
            }
          },
          writeFileSync: ((filePath: string, data: any, options: any) => {
            if (capturedRoot) {
              const exactNuspec = path.resolve(path.join(capturedRoot, "nuget-packages", "foo", "1.0.0", "foo.nuspec"));
              if (path.resolve(String(filePath)) === exactNuspec) {
                writeAttempts += 1;
                const flag = typeof options === "string" ? options : options?.flag;
                expect(flag).toBe("wx");
                try {
                  const res = fs.writeFileSync(filePath, data, options);
                  successfulWrites += 1;
                  return res;
                } catch (writeErr) {
                  capturedExistingBytesAfterReject = fs.readFileSync(filePath, "utf8");
                  throw writeErr;
                }
              }
            }
            return fs.writeFileSync(filePath, data, options);
          }) as unknown as typeof fs.writeFileSync,
          execFileSync: () => {
            buildExecuted = true;
            return Buffer.from("");
          },
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeDefined();
      expect(thrownError).not.toBeNull();
      const primaryErr = thrownError instanceof OrderedTransactionFailure ? thrownError.issues[0] : thrownError;
      expect(typeof primaryErr === "object" && primaryErr !== null && Object.prototype.hasOwnProperty.call(primaryErr, "code")).toBe(true);
      expect(extractErrnoCode(primaryErr)).toBe("EEXIST");

      expect(writeAttempts).toBe(1);
      expect(successfulWrites).toBe(0);
      expect(capturedExistingBytesAfterReject).toBe(preExistingContent);
      expect(buildExecuted).toBe(false);
    } finally {
      if (capturedRoot && fs.existsSync(capturedRoot) && capturedRootId) {
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: capturedRootId });
      }
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  it("destination mutation: pre-existing localSource destination fails with wx without overwrite or byte mutation", () => {
    const parentHandle = createIdentityBoundTempDir("oag-dest-local-exists-");
    let capturedRoot: string | undefined;
    let capturedRootId: NodeIdentity | undefined;
    const preExistingContent = "PRE_EXISTING_LOCAL_NUPKG_DO_NOT_OVERWRITE";
    let writeAttempts = 0;
    let capturedExistingBytesAfterReject: string | undefined;
    let successfulWrites = 0;
    let buildExecuted = false;
    let thrownError: any = null;

    try {
      const cache = path.join(parentHandle.dir, "cache");
      createDiskPackage(cache, "Foo", "1.0.0");

      try {
        createStagedHarness("dotnet", {
          tmpdir: () => parentHandle.dir,
          nugetPackages: cache,
          mkdtempSync: (prefix) => {
            const r = fs.mkdtempSync(prefix);
            capturedRoot = r;
            capturedRootId = captureDirIdentity(r, "stagedRoot");
            return r;
          },
          copyFileSync: (src, dest) => {
            if (String(dest).endsWith("RoslynHelper.csproj")) {
              fs.writeFileSync(dest, tinyCsproj("Foo", "1.0.0"));
              return;
            }
            fs.copyFileSync(src, dest);
          },
          afterDiscoveryBeforeSeed: () => {
            if (capturedRoot) {
              const destNupkg = path.join(capturedRoot, "nuget-source", "foo.1.0.0.nupkg");
              fs.mkdirSync(path.dirname(destNupkg), { recursive: true });
              fs.writeFileSync(destNupkg, preExistingContent);
            }
          },
          writeFileSync: ((filePath: string, data: any, options: any) => {
            if (capturedRoot) {
              const exactLocalDest = path.resolve(path.join(capturedRoot, "nuget-source", "foo.1.0.0.nupkg"));
              if (path.resolve(String(filePath)) === exactLocalDest) {
                writeAttempts += 1;
                const flag = typeof options === "string" ? options : options?.flag;
                expect(flag).toBe("wx");
                try {
                  const res = fs.writeFileSync(filePath, data, options);
                  successfulWrites += 1;
                  return res;
                } catch (writeErr) {
                  capturedExistingBytesAfterReject = fs.readFileSync(filePath, "utf8");
                  throw writeErr;
                }
              }
            }
            return fs.writeFileSync(filePath, data, options);
          }) as unknown as typeof fs.writeFileSync,
          execFileSync: () => {
            buildExecuted = true;
            return Buffer.from("");
          },
        });
      } catch (e) {
        thrownError = e;
      }

      expect(thrownError).toBeDefined();
      expect(thrownError).not.toBeNull();
      const primaryErr = thrownError instanceof OrderedTransactionFailure ? thrownError.issues[0] : thrownError;
      expect(typeof primaryErr === "object" && primaryErr !== null && Object.prototype.hasOwnProperty.call(primaryErr, "code")).toBe(true);
      expect(extractErrnoCode(primaryErr)).toBe("EEXIST");

      expect(writeAttempts).toBe(1);
      expect(successfulWrites).toBe(0);
      expect(capturedExistingBytesAfterReject).toBe(preExistingContent);
      expect(buildExecuted).toBe(false);
    } finally {
      if (capturedRoot && fs.existsSync(capturedRoot) && capturedRootId) {
        removeExactIdentityBoundDir({ dir: capturedRoot, identity: capturedRootId });
      }
      removeIdentityBoundTempDir(parentHandle);
    }
  });

  describe("Windows .NET temporary-cli-home persistent-PATH containment", () => {
    it("allowlistedEnv contains exact DOTNET_ADD_GLOBAL_TOOLS_TO_PATH='0' and clean PATH", () => {
      const mockStaged: StagedHarness = {
        root: "C:\\fake\\root",
        identity: { dev: "1", ino: "2", kind: "directory" },
        candidateDll: "C:\\fake\\root\\candidate.dll",
        cliHome: "C:\\fake\\root\\cli-home",
        packages: "C:\\fake\\root\\packages",
        httpCache: "C:\\fake\\root\\http-cache",
        tmp: "C:\\fake\\root\\tmp",
        logs: "C:\\fake\\root\\logs",
        nugetConfig: "C:\\fake\\root\\nuget.config",
        localSource: "C:\\fake\\root\\local-source",
        project: "C:\\fake\\root\\project",
        childCloseConfirmed: false,
      };
      const env = allowlistedEnv("C:\\fake\\dotnet\\dotnet.exe", mockStaged);

      expect(env.DOTNET_CLI_HOME).toBe("C:\\fake\\root\\cli-home");
      expect(env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");

      // Verify exactly one case-insensitive spelling
      const matchKeys = Object.keys(env).filter(
        (k) => k.toLowerCase() === "dotnet_add_global_tools_to_path"
      );
      expect(matchKeys).toEqual(["DOTNET_ADD_GLOBAL_TOOLS_TO_PATH"]);

      // Verify PATH excludes cli-home\.dotnet\tools
      const pathValue = env.PATH ?? "";
      expect(pathValue.toLowerCase()).not.toContain("cli-home");
      expect(pathValue.toLowerCase()).not.toContain(".dotnet\\tools");
    });
  });
});
