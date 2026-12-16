/**
 * Package boundary test: @openagentgraph/kernel must stay free of server/provider/DB deps.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import { createRequire } from "module";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(packageRoot, "package.json"));

const FORBIDDEN_PACKAGE_NAMES = [
  "@openagentgraph/backend",
  "fastify",
  "@fastify/cors",
  "@hono/node-server",
  "hono",
  "@modelcontextprotocol/sdk",
  "openai",
  "better-sqlite3",
  "drizzle-orm",
  "drizzle-kit",
  "express",
  "axios",
  "node-fetch",
  "undici",
] as const;

const FORBIDDEN_IMPORT_PATTERNS = [
  /@openagentgraph\/backend/,
  /fastify/,
  /@fastify\//,
  /\bhono\b/,
  /@hono\//,
  /@modelcontextprotocol\//,
  /\bopenai\b/,
  /better-sqlite3/,
  /drizzle-orm/,
  /drizzle-kit/,
  /\bexpress\b/,
  /\baxios\b/,
  /node-fetch/,
  /\bundici\b/,
  /\/routes\//,
  /\/db\//,
  /\/mcp\//,
  /\/providers\//,
] as const;

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      collectSourceFiles(full, acc);
      continue;
    }
    if (/\.(ts|js|mts|cts|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) {
      acc.push(full);
    }
  }
  return acc;
}

function walkProductionDependencies(startName: string): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const queue: Array<{ name: string; chain: string[] }> = [{ name: startName, chain: [startName] }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.name)) continue;
    seen.set(current.name, current.chain);

    let pkgJsonPath: string;
    try {
      pkgJsonPath = require.resolve(`${current.name}/package.json`, {
        paths: [packageRoot],
      });
    } catch {
      continue;
    }

    let pkg: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    try {
      pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as typeof pkg;
    } catch {
      continue;
    }

    const deps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
    };
    for (const depName of Object.keys(deps)) {
      if (seen.has(depName)) continue;
      queue.push({ name: depName, chain: [...current.chain, depName] });
    }
  }

  return seen;
}

describe("@openagentgraph/kernel package boundary", () => {
  it("declares only allowed production dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      name: string;
    };
    const depNames = Object.keys(pkg.dependencies ?? {});
    expect(depNames.sort()).toEqual(["@openagentgraph/shared", "typescript"].sort());
    for (const forbidden of FORBIDDEN_PACKAGE_NAMES) {
      expect(depNames).not.toContain(forbidden);
    }
  });

  it("production dependency tree excludes forbidden packages and backend", () => {
    const tree = walkProductionDependencies("@openagentgraph/kernel");
    for (const forbidden of FORBIDDEN_PACKAGE_NAMES) {
      const chain = tree.get(forbidden);
      expect(chain, `forbidden package reachable: ${forbidden} via ${chain?.join(" -> ")}`).toBeUndefined();
    }
    expect(tree.has("@openagentgraph/backend")).toBe(false);
  });

  it("source imports do not reference forbidden modules or backend paths", () => {
    const sources = collectSourceFiles(path.join(packageRoot, "src"));
    expect(sources.length).toBeGreaterThan(10);

    const offenders: string[] = [];
    for (const file of sources) {
      const text = fs.readFileSync(file, "utf8");
      const importSpecs = [
        ...text.matchAll(/(?:from\s+|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/g),
      ].map((match) => match[1]);
      for (const spec of importSpecs) {
        for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
          if (pattern.test(spec)) {
            offenders.push(`${path.relative(packageRoot, file)}: ${spec}`);
          }
        }
        if (spec.includes("packages/backend") || spec.includes("@openagentgraph/backend")) {
          offenders.push(`${path.relative(packageRoot, file)}: ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("exposes runKernelWorkspaceScan from the public entrypoint", async () => {
    const mod = await import("./index.js");
    expect(typeof mod.runKernelWorkspaceScan).toBe("function");
    expect(typeof mod.scanWorkspaceCodebase).toBe("function");
    expect(mod.IgnoreEngine).toBeDefined();
  });
});
