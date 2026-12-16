import { afterEach, describe, expect, it, vi } from "vitest";
import { createContainedDotnetEnvironment } from "./containedDotnetEnvironment.js";

describe("createContainedDotnetEnvironment", () => {
  it("yields canonical pins when controlled keys are missing", () => {
    const base: NodeJS.ProcessEnv = {
      PATH: "C:\\Windows\\System32;C:\\Program Files\\dotnet",
      USER: "testuser",
    };
    const result = createContainedDotnetEnvironment(base);
    expect(result.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(result.DOTNET_NOLOGO).toBe("1");
    expect(result.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(result.PATH).toBe(base.PATH);
    expect(result.USER).toBe(base.USER);
  });

  it("overrides enabled or contrary values for controlled keys", () => {
    const base: NodeJS.ProcessEnv = {
      DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "1",
      DOTNET_NOLOGO: "0",
      DOTNET_CLI_TELEMETRY_OPTOUT: "0",
    };
    const result = createContainedDotnetEnvironment(base);
    expect(result.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(result.DOTNET_NOLOGO).toBe("1");
    expect(result.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
  });

  it("removes mixed-case and duplicate-case variants and outputs exactly one canonical key", () => {
    const base: NodeJS.ProcessEnv = {
      dotnet_add_global_tools_to_path: "1",
      Dotnet_Add_Global_Tools_To_Path: "true",
      DOTNET_ADD_GLOBAL_TOOLS_TO_PATH: "yes",
      dotnet_nologo: "0",
      Dotnet_Nologo: "false",
      DOTNET_NOLOGO: "0",
      dotnet_cli_telemetry_optout: "false",
      Dotnet_Cli_Telemetry_Optout: "0",
      DOTNET_CLI_TELEMETRY_OPTOUT: "0",
      Unrelated_Key: "keep-me",
    };

    const result = createContainedDotnetEnvironment(base);

    expect(result.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(result.DOTNET_NOLOGO).toBe("1");
    expect(result.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(result.Unrelated_Key).toBe("keep-me");

    expect(result["dotnet_add_global_tools_to_path"]).toBeUndefined();
    expect(result["Dotnet_Add_Global_Tools_To_Path"]).toBeUndefined();
    expect(result["dotnet_nologo"]).toBeUndefined();
    expect(result["Dotnet_Nologo"]).toBeUndefined();
    expect(result["dotnet_cli_telemetry_optout"]).toBeUndefined();
    expect(result["Dotnet_Cli_Telemetry_Optout"]).toBeUndefined();

    const keys = Object.keys(result);
    const addGlobalMatches = keys.filter(
      (k) => k.toUpperCase() === "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH"
    );
    const nologoMatches = keys.filter(
      (k) => k.toUpperCase() === "DOTNET_NOLOGO"
    );
    const telemetryMatches = keys.filter(
      (k) => k.toUpperCase() === "DOTNET_CLI_TELEMETRY_OPTOUT"
    );

    expect(addGlobalMatches).toEqual(["DOTNET_ADD_GLOBAL_TOOLS_TO_PATH"]);
    expect(nologoMatches).toEqual(["DOTNET_NOLOGO"]);
    expect(telemetryMatches).toEqual(["DOTNET_CLI_TELEMETRY_OPTOUT"]);
  });

  it("does not mutate a frozen base object and preserves unrelated values byte-for-byte", () => {
    const base = Object.freeze({
      Path: "C:\\Windows\\System32;C:\\Program Files\\dotnet",
      DOTNET_CLI_HOME: "C:\\Users\\testuser\\.dotnet",
      USERPROFILE: "C:\\Users\\testuser",
      DOTNET_ROOT: "C:\\Program Files\\dotnet",
      DOTNET_ROOT_X64: "C:\\Program Files\\dotnet",
      FOO_BAR: "baz",
      dotnet_nologo: "0",
    });

    const result = createContainedDotnetEnvironment(base);

    expect(result.Path).toBe(base.Path);
    expect(result.DOTNET_CLI_HOME).toBe(base.DOTNET_CLI_HOME);
    expect(result.USERPROFILE).toBe(base.USERPROFILE);
    expect(result.DOTNET_ROOT).toBe(base.DOTNET_ROOT);
    expect(result.DOTNET_ROOT_X64).toBe(base.DOTNET_ROOT_X64);
    expect(result.FOO_BAR).toBe(base.FOO_BAR);

    expect(base.dotnet_nologo).toBe("0");
    expect((base as Record<string, unknown>).DOTNET_NOLOGO).toBeUndefined();
    expect(Object.isFrozen(base)).toBe(true);
  });

  it("returns fresh independent object instances across invocations", () => {
    const base: NodeJS.ProcessEnv = { FOO: "bar" };
    const result1 = createContainedDotnetEnvironment(base);
    const result2 = createContainedDotnetEnvironment(base);

    expect(result1).not.toBe(result2);
    expect(result1).not.toBe(base);

    result1.FOO = "mutated";
    expect(result2.FOO).toBe("bar");
    expect(base.FOO).toBe("bar");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to process.env without mutating process.env", () => {
    vi.stubEnv("CUSTOM_ENV_TEST_VAR", "parent_preserved_value");
    const parentEnvSnapshot = { ...process.env };

    const result = createContainedDotnetEnvironment();

    expect(process.env).toEqual(parentEnvSnapshot);
    expect(result).not.toBe(process.env);
    expect(result.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH).toBe("0");
    expect(result.DOTNET_NOLOGO).toBe("1");
    expect(result.DOTNET_CLI_TELEMETRY_OPTOUT).toBe("1");
    expect(result.CUSTOM_ENV_TEST_VAR).toBe("parent_preserved_value");
  });
});
