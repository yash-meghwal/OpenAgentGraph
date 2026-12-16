import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { guard } = vi.hoisted(() => ({
  guard: (name: string) => () => {
    throw new Error(`Guard triggered: unexpected external operation '${name}' during environment test.`);
  },
}));

vi.mock("child_process", () => ({
  spawn: guard("child_process.spawn"),
  execFile: guard("child_process.execFile"),
  execFileSync: guard("child_process.execFileSync"),
  exec: guard("child_process.exec"),
  execSync: guard("child_process.execSync"),
  fork: guard("child_process.fork"),
}));

vi.mock("node:child_process", () => ({
  spawn: guard("node:child_process.spawn"),
  execFile: guard("node:child_process.execFile"),
  execFileSync: guard("node:child_process.execFileSync"),
  exec: guard("node:child_process.exec"),
  execSync: guard("node:child_process.execSync"),
  fork: guard("node:child_process.fork"),
}));

vi.mock("fs", () => {
  const handler = {
    get(_: unknown, prop: string) {
      return guard(`fs.${prop}`);
    },
  };
  return {
    default: new Proxy({}, handler),
    ...new Proxy({}, handler),
  };
});

vi.mock("node:fs", () => {
  const handler = {
    get(_: unknown, prop: string) {
      return guard(`node:fs.${prop}`);
    },
  };
  return {
    default: new Proxy({}, handler),
    ...new Proxy({}, handler),
  };
});

vi.mock("fs/promises", () => ({
  default: new Proxy({}, {
    get(_: unknown, prop: string) {
      return guard(`fs/promises.${prop}`);
    },
  }),
}));

vi.mock("node:fs/promises", () => ({
  default: new Proxy({}, {
    get(_: unknown, prop: string) {
      return guard(`node:fs/promises.${prop}`);
    },
  }),
}));

import { allowlistedEnv, type StagedHarness } from "./graphRelevanceBaselineFixture.harness.js";

describe("graphRelevanceBaselineFixture child environment isolation", () => {
  let incomingEnvSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    incomingEnvSnapshot = { ...process.env };
    vi.stubEnv("UNWANTED_AMBIENT_LEAK", "should_not_leak");
    vi.stubEnv("OPENAGENTGRAPH_ROSLYN_HELPER_PATH", "caller_override_should_not_spread");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    expect(process.env).toEqual(incomingEnvSnapshot);
  });

  it("injects exact staged candidateDll as OPENAGENTGRAPH_ROSLYN_HELPER_PATH and preserves pins", () => {
    const syntheticStaged: StagedHarness = {
      root: "C:\\staged\\root",
      identity: { dev: 1n, ino: 2n },
      candidateDll: "C:\\staged\\root\\packages\\backend\\scanner-tools\\roslyn-helper\\bin\\Release\\net8.0\\RoslynHelper.dll",
      cliHome: "C:\\staged\\root\\cli-home",
      packages: "C:\\staged\\root\\nuget-packages",
      httpCache: "C:\\staged\\root\\nuget-http-cache",
      tmp: "C:\\staged\\root\\tmp",
      logs: "C:\\staged\\root\\logs",
      nugetConfig: "C:\\staged\\root\\NuGet.Config",
      localSource: "C:\\staged\\root\\nuget-source",
      project: "C:\\staged\\root\\packages\\backend\\scanner-tools\\roslyn-helper\\RoslynHelper.csproj",
      childCloseConfirmed: true,
    };

    const windows = process.platform === "win32";
    const dotnetRoot = windows ? "C:\\fake-dotnet" : "/fake-dotnet";
    const dotnetExe = path.join(dotnetRoot, windows ? "dotnet.exe" : "dotnet");
    const env = allowlistedEnv(dotnetExe, syntheticStaged);

    // Exact candidateDll injected from staged object, not caller ambient env
    expect(env.OPENAGENTGRAPH_ROSLYN_HELPER_PATH).toBe(syntheticStaged.candidateDll);
    expect(env.OPENAGENTGRAPH_ROSLYN_HELPER_PATH).not.toBe("caller_override_should_not_spread");

    // Ambient variables must not spread into allowlisted child environment
    expect(env.UNWANTED_AMBIENT_LEAK).toBeUndefined();

    // Mandatory .NET pins preserved
    expect(env.DOTNET_ROOT).toBe(dotnetRoot);
    expect(env.DOTNET_CLI_HOME).toBe(syntheticStaged.cliHome);
    expect(env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(env.DOTNET_NOLOGO).toBe("1");
    expect(env.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(env.DOTNET_SKIP_FIRST_TIME_EXPERIENCE).toBe("1");
    expect(env.DOTNET_MULTILEVEL_LOOKUP).toBe("0");
    expect(env.DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER).toBe("1");
    expect(env.MSBUILDDISABLENODEREUSE).toBe("1");
    expect(env.NUGET_PACKAGES).toBe(syntheticStaged.packages);
    expect(env.NUGET_HTTP_CACHE_PATH).toBe(syntheticStaged.httpCache);
    expect(env.NUGET_CERT_REVOCATION_MODE).toBe("offline");

    // Paths constrained to staged root
    expect(env.TEMP).toBe(syntheticStaged.tmp);
    expect(env.TMP).toBe(syntheticStaged.tmp);
    expect(env.USERPROFILE).toBe(syntheticStaged.cliHome);
    expect(env.HOME).toBe(syntheticStaged.cliHome);
    expect(env.APPDATA).toBe(syntheticStaged.cliHome);
    expect(env.LOCALAPPDATA).toBe(syntheticStaged.cliHome);

    // No ambient PATH entries or Windows drive prefixes in a POSIX search path.
    if (windows) {
      const sysRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
      expect(env.PATH?.split(path.delimiter)).toEqual([dotnetRoot, path.join(sysRoot, "System32")]);
    } else {
      expect(env.PATH).toBe(dotnetRoot);
      expect(env.TMPDIR).toBe(syntheticStaged.tmp);
      expect(env.SystemRoot).toBeUndefined();
      expect(env.WINDIR).toBeUndefined();
    }
  });
});
