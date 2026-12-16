const CONTROLLED_KEYS_UPPERCASE = new Set([
  "DOTNET_ADD_GLOBAL_TOOLS_TO_PATH",
  "DOTNET_NOLOGO",
  "DOTNET_CLI_TELEMETRY_OPTOUT",
]);

/**
 * Creates a fresh child process environment object with mandatory .NET CLI
 * containment pins applied last, ensuring no duplicate or mixed-case variants
 * conflict on Windows or trigger persistent global tool PATH registration.
 *
 * Preserves all unrelated environment variables (including PATH/Path,
 * DOTNET_CLI_HOME, USERPROFILE/HOME, DOTNET_ROOT, and architecture pins)
 * without mutation of the base input or process.env.
 */
export function createContainedDotnetEnvironment(
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(base)) {
    if (key && !CONTROLLED_KEYS_UPPERCASE.has(key.toUpperCase())) {
      env[key] = value;
    }
  }

  // Mandatory canonical child environment pins applied LAST.
  env.DOTNET_ADD_GLOBAL_TOOLS_TO_PATH = "0";
  env.DOTNET_NOLOGO = "1";
  env.DOTNET_CLI_TELEMETRY_OPTOUT = "1";

  return env;
}
