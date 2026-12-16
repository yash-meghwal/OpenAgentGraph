/**
 * Slice 2B boundary tests for the public offline CLI package.
 */
import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { OAG_CLI_COMMANDS, resolveOagCliEntry } from "./oagCli.js";
// Note: no backendCli module — dispatch lives only in oagCli.ts


const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(packageRoot, "package.json"));

const FORBIDDEN = [
  "@openagentgraph/backend",
  "fastify",
  "@fastify/cors",
  "hono",
  "@hono/node-server",
  "@modelcontextprotocol/sdk",
  "openai",
  "better-sqlite3",
  "drizzle-orm",
  "drizzle-kit",
] as const;

function walkProductionDeps(startName: string): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const queue: Array<{ name: string; chain: string[] }> = [{ name: startName, chain: [startName] }];
  while (queue.length) {
    const current = queue.shift()!;
    if (seen.has(current.name)) continue;
    seen.set(current.name, current.chain);
    let pkgJsonPath: string;
    try {
      pkgJsonPath = require.resolve(`${current.name}/package.json`, { paths: [packageRoot] });
    } catch {
      continue;
    }
    let pkg: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    try {
      pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    } catch {
      continue;
    }
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
    for (const dep of Object.keys(deps)) {
      if (!seen.has(dep)) queue.push({ name: dep, chain: [...current.chain, dep] });
    }
  }
  return seen;
}

describe("@openagentgraph/cli package boundary", () => {
  it("declares only offline production dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual(
      ["@openagentgraph/kernel", "@openagentgraph/shared"].sort()
    );
  });

  it("production dependency tree excludes backend and server/provider/DB packages", () => {
    const tree = walkProductionDeps("@openagentgraph/cli");
    for (const forbidden of FORBIDDEN) {
      expect(tree.get(forbidden), `reachable: ${forbidden} via ${tree.get(forbidden)?.join(" -> ")}`).toBeUndefined();
    }
  });

  it("dispatch entries resolve under kernel and never backend", () => {
    for (const command of OAG_CLI_COMMANDS) {
      const entry = resolveOagCliEntry(command)!;
      const normalized = entry.replace(/\\/g, "/");
      expect(normalized).toMatch(/kernel/);
      expect(normalized).not.toMatch(/\/backend\//);
      expect(fs.existsSync(entry)).toBe(true);
    }
  });

  it("source does not import backend or server packages", () => {
    const srcDir = path.join(packageRoot, "src");
    const offenders: string[] = [];
    for (const name of fs.readdirSync(srcDir)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const text = fs.readFileSync(path.join(srcDir, name), "utf8");
      if (/@openagentgraph\/backend|fastify|openai|better-sqlite3|drizzle|@modelcontextprotocol/.test(text)) {
        // allow comments mentioning backend in transitional files
        const lines = text.split(/\r?\n/).filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"));
        const code = lines.join("\n");
        if (/from\s+['"]@openagentgraph\/backend|require\(['"]@openagentgraph\/backend|from\s+['"]fastify|from\s+['"]openai/.test(code)) {
          offenders.push(name);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
