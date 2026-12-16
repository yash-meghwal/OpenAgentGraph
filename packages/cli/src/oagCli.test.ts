import fs from "fs";
import { describe, expect, it } from "vitest";
import { OAG_CLI_COMMANDS, resolveOagCliEntry, renderOagCliHelp } from "./oagCli.js";

describe("oag CLI routing", () => {
  it("resolves a kernel offline entry for every published command", () => {
    for (const command of OAG_CLI_COMMANDS) {
      const entry = resolveOagCliEntry(command);
      expect(entry, command).toBeTruthy();
      expect(fs.existsSync(entry!), command).toBe(true);
      expect(entry!.replace(/\\/g, "/"), command).toMatch(/@openagentgraph[\\/]kernel|packages[\\/]kernel/);
      expect(entry!.replace(/\\/g, "/"), command).not.toMatch(/@openagentgraph[\\/]backend|packages[\\/]backend/);
    }
  });

  it("help documents offline dogfood and Product Graph routing", () => {
    const help = renderOagCliHelp();
    expect(help).toMatch(/offline_static|offline static/i);
    expect(help).toMatch(/npm run dogfood/);
    expect(help).toMatch(/product-graph-id/i);
    expect(help).toMatch(/backend/i);
  });
});
