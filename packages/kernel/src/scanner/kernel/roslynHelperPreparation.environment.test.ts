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

import { probeDotNetSdkAvailability } from "./roslynHelperPreparation.js";

function mockChildOnce(input: { exitCode?: number; stderr?: string; error?: Error }) {
  spawnMock.mockImplementationOnce(() => {
    const child = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stderr = new EventEmitter();
    child.kill = vi.fn();

    queueMicrotask(() => {
      if (input.error) {
        child.emit("error", input.error);
        return;
      }
      if (input.stderr) child.stderr.emit("data", input.stderr);
      child.emit("close", input.exitCode ?? 0);
    });
    return child;
  });
}

describe("roslynHelperPreparation environment containment", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes contained child environment with mandatory pins to dotnet --version probe", async () => {
    mockChildOnce({ exitCode: 0 });

    vi.stubEnv("CUSTOM_ROSLYN_VAR", "probe_survives");
    const parentEnvSnapshot = { ...process.env };

    const result = await probeDotNetSdkAvailability();

    expect(process.env).toEqual(parentEnvSnapshot);
    expect(result.available).toBe(true);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0][0]).toBe("dotnet");
    expect(spawnMock.mock.calls[0][1]).toEqual(["--version"]);

    const spawnOptions = spawnMock.mock.calls[0][2];
    expect(spawnOptions).toBeDefined();
    expect(spawnOptions.env).toBeDefined();

    expect(spawnOptions.env).not.toBe(process.env);
    expect(spawnOptions.env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(spawnOptions.env.DOTNET_NOLOGO).toBe("1");
    expect(spawnOptions.env.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(spawnOptions.env.CUSTOM_ROSLYN_VAR).toBe("probe_survives");
  });

  it("overrides hostile parent settings and strips casing variants in probe", async () => {
    vi.stubEnv("DOTNET_ADD_GLOBAL_TOOLS_TO_PATH", "true");
    vi.stubEnv("Dotnet_Nologo", "0");
    vi.stubEnv("DOTNET_CLI_TELEMETRY_OPTOUT", "0");
    vi.stubEnv("CUSTOM_SDK_SETTING", "preserved");

    const parentEnvSnapshot = { ...process.env };

    mockChildOnce({ exitCode: 0 });

    const result = await probeDotNetSdkAvailability();

    expect(process.env).toEqual(parentEnvSnapshot);
    expect(result.available).toBe(true);

    const spawnEnv = spawnMock.mock.calls[0][2].env;
    expect(spawnEnv).not.toBe(process.env);
    expect(spawnEnv.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(spawnEnv.DOTNET_NOLOGO).toBe("1");
    expect(spawnEnv.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(spawnEnv.Dotnet_Nologo).toBeUndefined();
    expect(spawnEnv.CUSTOM_SDK_SETTING).toBe("preserved");
  });

  it("handles failure exit code safely with contained environment", async () => {
    vi.stubEnv("FAILURE_CASE_VAR", "still_here");
    const parentEnvSnapshot = { ...process.env };

    mockChildOnce({ exitCode: 1, stderr: "not found" });

    const result = await probeDotNetSdkAvailability();

    expect(process.env).toEqual(parentEnvSnapshot);
    expect(result.available).toBe(false);
    expect(result.reason).toBe("not found");

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const spawnEnv = spawnMock.mock.calls[0][2].env;
    expect(spawnEnv).not.toBe(process.env);
    expect(spawnEnv.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(spawnEnv.DOTNET_NOLOGO).toBe("1");
    expect(spawnEnv.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(spawnEnv.FAILURE_CASE_VAR).toBe("still_here");
  });
});
