import { EventEmitter } from "events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import { runAnalyzerHelper } from "./analyzerHelperRunner.js";

function mockChildOnce(input: { exitCode?: number; stdout?: string; stderr?: string; error?: Error }) {
  spawnMock.mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write: vi.fn(), end: vi.fn() };
    child.kill = vi.fn();

    queueMicrotask(() => {
      if (input.error) {
        child.emit("error", input.error);
        return;
      }
      if (input.stdout) child.stdout.emit("data", input.stdout);
      if (input.stderr) child.stderr.emit("data", input.stderr);
      child.emit("close", input.exitCode ?? 0);
    });
    return child;
  });
}

describe("analyzerHelperRunner environment containment", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes contained child environment with mandatory pins to spawned analyzer", async () => {
    mockChildOnce({ exitCode: 0, stdout: "{\"ok\":true}" });

    vi.stubEnv("UNRELATED_TEST_VAR", "survives_parent");
    const parentEnvSnapshot = { ...process.env };

    const result = await runAnalyzerHelper({
      run: {
        command: ["dotnet", "exec", "RoslynHelper.dll"],
        workspaceRoot: "C:\\test\\workspace",
      },
    });

    expect(process.env).toEqual(parentEnvSnapshot);
    expect(result.ok).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    const spawnOptions = spawnMock.mock.calls[0][2];
    expect(spawnOptions).toBeDefined();
    expect(spawnOptions.env).toBeDefined();

    // Verify child.env is a different object from process.env
    expect(spawnOptions.env).not.toBe(process.env);

    // Verify mandatory child pins
    expect(spawnOptions.env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(spawnOptions.env.DOTNET_NOLOGO).toBe("1");
    expect(spawnOptions.env.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");

    // Verify unrelated value survived in child
    expect(spawnOptions.env.UNRELATED_TEST_VAR).toBe("survives_parent");
  });

  it("overrides hostile parent environment variables and removes casing duplicates", async () => {
    // Scoped hostile settings via vi.stubEnv
    vi.stubEnv("DOTNET_ADD_GLOBAL_TOOLS_TO_PATH", "1");
    vi.stubEnv("dotnet_nologo", "0");
    vi.stubEnv("Dotnet_Cli_Telemetry_Optout", "false");
    vi.stubEnv("UNCONTROLLED_CUSTOM_VAR", "survives");

    const parentEnvSnapshot = { ...process.env };

    mockChildOnce({ exitCode: 0, stdout: "ok" });

    await runAnalyzerHelper({
      run: {
        command: ["dotnet", "build", "Helper.csproj"],
        workspaceRoot: "C:\\test\\workspace",
      },
    });

    expect(process.env).toEqual(parentEnvSnapshot);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const spawnEnv = spawnMock.mock.calls[0][2].env;

    // Verify child.env is a different object
    expect(spawnEnv).not.toBe(process.env);

    // Canonical pins enforced
    expect(spawnEnv.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(spawnEnv.DOTNET_NOLOGO).toBe("1");
    expect(spawnEnv.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");

    // Case variants stripped
    expect(spawnEnv.dotnet_nologo).toBeUndefined();
    expect(spawnEnv.Dotnet_Cli_Telemetry_Optout).toBeUndefined();

    // Unrelated variable preserved
    expect(spawnEnv.UNCONTROLLED_CUSTOM_VAR).toBe("survives");
  });

  it("handles failure exit code deterministically while maintaining containment and parent isolation", async () => {
    vi.stubEnv("UNRELATED_FAIL_VAR", "still_safe");
    const parentEnvSnapshot = { ...process.env };

    mockChildOnce({ exitCode: 1, stderr: "build failed" });

    const result = await runAnalyzerHelper({
      run: {
        command: ["dotnet", "exec", "FailingHelper.dll"],
        workspaceRoot: "C:\\test\\workspace",
      },
    });

    expect(process.env).toEqual(parentEnvSnapshot);
    expect(result.ok).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    const spawnEnv = spawnMock.mock.calls[0][2].env;
    expect(spawnEnv).not.toBe(process.env);
    expect(spawnEnv.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(spawnEnv.DOTNET_NOLOGO).toBe("1");
    expect(spawnEnv.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(spawnEnv.UNRELATED_FAIL_VAR).toBe("still_safe");
  });
});
