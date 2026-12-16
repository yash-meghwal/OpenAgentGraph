import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, describe, expect, it } from "vitest";
import { runVerifyGraphCli } from "./verifyGraph.js";

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
}

function cleanupFixtureBuildArtifactsUnder(fixturesRoot: string) {
  const targets = [
    "fixture-csharp-wpf",
    "fixture-csharp-media-player",
    "fixture-mixed-polyglot",
  ];
  for (const name of targets) {
    const root = path.join(fixturesRoot, name);
    const queue = [root];
    while (queue.length > 0) {
      const dir = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        // Only remove MSBuild intermediate `obj/` trees. Some fixtures intentionally ship `bin/` samples.
        if (entry.name === "obj") {
          fs.rmSync(full, { recursive: true, force: true });
          continue;
        }
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".oag") continue;
        queue.push(full);
      }
    }
  }
}

afterEach(() => {
  cleanupFixtureBuildArtifactsUnder(path.join(repoRoot(), "tests", "fixtures", "graph"));
});

describe("verifyGraph cli", () => {
  it("passes all bundled graph fixtures", async () => {
    const fixturesRoot = path.join(repoRoot(), "tests", "fixtures", "graph");
    const payload = await runVerifyGraphCli([
      "--fixtures",
      fixturesRoot,
      "--json",
    ]);
    expect(payload.passed).toBe(true);
    expect(payload.fixtureCount).toBeGreaterThanOrEqual(55);
    expect(payload.results.map((result) => result.fixture)).toEqual(expect.arrayContaining([
      "mixed-dotnet-node",
      "wrapper-layout",
      "gitignore-dist",
      "empty-greenfield",
      "nested-gitignore",
      "fixture-python-app",
      "fixture-cpp-cmake",
      "fixture-swift-package",
      "fixture-unsupported-scala",
      "dockerignore-artifacts",
      "fixture-csharp-wpf",
      "fixture-csharp-media-player",
      "fixture-mixed-polyglot",
      "fixture-scripts-shell",
      "fixture-empty",
      "fixture-next-app",
      "fixture-python-django",
      "fixture-java-maven",
      "fixture-go-module",
      "fixture-rust-workspace",
      "fixture-terraform",
      "fixture-docs-only",
      "fixture-docs-mixed-code",
      "fixture-docs-broken-links",
      "fixture-asset-heavy",
      "fixture-mixed-mobile-backend",
      "fixture-mixed-game-native",
      "fixture-php-symfony-lite",
      "fixture-ruby-sinatra-lite",
      "fixture-agentic-harness-good",
      "fixture-agentic-harness-missing",
      "fixture-agentic-harness-conflicting",
      "fixture-agentic-harness-noisy",
    ]));
    expect(payload.agenticSdlcGates.passed).toBe(true);
    expect(payload.agenticSdlcGates.summary.goodScore).toBeGreaterThanOrEqual(70);
    expect(payload.agenticSdlcGates.summary.goodScore).toBeGreaterThan(payload.agenticSdlcGates.summary.noisyScore);
    expect(payload.agenticSdlcGates.fixtureResults).toHaveLength(4);
    expect(payload.agenticSdlcGates.measuredSamples.length).toBeGreaterThan(0);
    expect(payload.releaseGates.passed).toBe(true);
    expect(payload.releaseGates.agentBenchmarkSuccessRate).toBeGreaterThanOrEqual(0.8);
    expect(payload.releaseGates.querySuccessRate).toBeGreaterThanOrEqual(0.8);
    expect(payload.releaseGates.pathSuccessRate).toBeGreaterThanOrEqual(0.8);
    expect(payload.releaseGates.misleadingHandoffRate).toBe(0);
  }, 120_000);
});