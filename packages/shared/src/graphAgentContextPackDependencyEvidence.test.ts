/**
 * Context packs must carry the scanner's recorded unresolved-dependency observations (JSON and
 * Markdown) without inventing exactness: occurrence counts stay occurrence counts, the scanner's
 * comma-joined, clipped specifier preview stays an opaque preview, invalid metadata is never read
 * as "all resolved", and budget pressure keeps the summary while trimming detail.
 */
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraph, UnifiedCodeGraphNode } from "./codeGraph.js";
import { buildGraphAgentContextPack, renderGraphAgentContextMarkdown } from "./graphAgentContextPack.js";

const ROOT = "C:\\Users\\demo\\project";

function graphWith(nodes: UnifiedCodeGraphNode[]): UnifiedCodeGraph {
  return {
    schemaVersion: "1",
    workspaceRoot: ROOT,
    generatedAt: "2026-01-01T00:00:00.000Z",
    activeScannerIds: ["typescript"],
    nodes: [
      ...nodes,
      { id: "doc:readme", kind: "doc_file", label: "README.md", path: "README.md" },
    ],
    edges: [],
    diagnostics: [],
  };
}

function file(path: string, metadata?: UnifiedCodeGraphNode["metadata"], kind: UnifiedCodeGraphNode["kind"] = "code_file"): UnifiedCodeGraphNode {
  return { id: `file:${kind}:${path}`, kind, label: path.split("/").pop()!, path, ...(metadata ? { metadata } : {}) };
}

/**
 * Budget 2000 is insufficient for these packs: assert the explicit budget error (never an oversized success),
 * then build at the reported fully-trimmed size, which must fit and exercises maximal detail trimming.
 */
function packAtTrimmedSize(graph: UnifiedCodeGraph, options: { goal: string }) {
  let error: (Error & { requestedBudget?: number; measuredSize?: number }) | undefined;
  try {
    buildGraphAgentContextPack(graph, { ...options, budget: 2000 });
  } catch (caught) {
    error = caught as typeof error;
  }
  expect(error?.name).toBe("GraphContextBudgetError");
  expect(error?.requestedBudget).toBe(2000);
  const pack = buildGraphAgentContextPack(graph, { ...options, budget: error!.measuredSize! });
  expect(JSON.stringify(pack).length).toBeLessThanOrEqual(error!.measuredSize!);
  return pack;
}

function evidence(pack: unknown) {
  return (pack as { dependencyEvidence?: Record<string, any> }).dependencyEvidence;
}

describe("unresolved dependency evidence in context packs", () => {
  it("reports recorded occurrences and keeps the scanner preview opaque (no split, no count/preview conflation)", () => {
    // 3 occurrences of 2 distinct specifiers; one specifier contains a comma, so the joined preview is ambiguous.
    const pack = buildGraphAgentContextPack(graphWith([
      file("src/billing.ts", {
        scannerImportCount: 5,
        scannerUnresolvedDependencyCount: 3,
        scannerUnresolvedDependencies: "./legacy/adjust.js, ./legacy/side,effect.js",
      }),
      file("src/ledger.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: 0 }),
    ]), { goal: "billing totals" });
    const ev = evidence(pack)!;
    expect(ev.scope).toBe("indexed_graph");
    expect(ev.status).toBe("unresolved_recorded");
    expect(ev.unresolvedOccurrenceCount).toBe(3);
    expect(ev.filesWithUnresolved).toBe(1);
    expect(ev.filesWithDependencyMetadata).toBe(2);
    expect(ev.filesWithRecordedZero).toBe(1);
    expect(ev.filesWithUnknownResult).toBe(0);
    expect(ev.occurrenceCountIsLowerBound).toBe(false);
    expect(ev.files).toEqual([{
      path: "src/billing.ts",
      unresolvedOccurrences: 3,
      specifierPreview: "./legacy/adjust.js, ./legacy/side,effect.js",
    }]);
    // No purported exact records are derived from the preview.
    expect(JSON.stringify(ev)).not.toMatch(/"specifiers"\s*:/);
    expect(ev.note).toMatch(/not an exact list/i);
    expect(ev.note).toMatch(/not a completeness certificate/i);
    expect(pack.coverageWarnings?.some((w) => w.code === "unresolved_dependencies_recorded" && w.severity === "warn")).toBe(true);
    // A recorded observation is a warning, not a declaration that the graph is unusable.
    expect(pack.status).toBe("graph_context_ready");
  });

  it("never treats missing, legacy or invalid metadata as proof that everything resolved", () => {
    const none = evidence(buildGraphAgentContextPack(graphWith([file("src/a.ts"), file("src/b.ts")]), {}))!;
    expect(none.status).toBe("not_recorded");
    expect(none.files).toEqual([]);
    expect(none.filesWithInvalidMetadata).toBe(0);

    const invalidValues: unknown[] = ["3", -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, { n: 1 }];
    for (const value of invalidValues) {
      const ev = evidence(buildGraphAgentContextPack(graphWith([
        file("src/a.ts", { scannerImportCount: 2, scannerUnresolvedDependencyCount: value as never }),
      ]), {}))!;
      expect(ev.status, String(value)).toBe("unknown");
      expect(ev.filesWithInvalidMetadata, String(value)).toBe(1);
      expect(ev.filesWithUnknownResult, String(value)).toBe(1);
      expect(ev.unknownFiles, String(value)).toEqual([{ path: "src/a.ts", reason: "invalid_unresolved_count" }]);
      expect(ev.unresolvedOccurrenceCount, String(value)).toBe(0);
      expect(ev.occurrenceCountIsLowerBound, String(value)).toBe(true);
    }

    // A preview without a usable count is still an unresolved observation, with an unknown count.
    const previewOnly = evidence(buildGraphAgentContextPack(graphWith([
      file("src/a.ts", { scannerUnresolvedDependencyCount: "two" as never, scannerUnresolvedDependencies: "./gone.js" }),
    ]), {}))!;
    expect(previewOnly.status).toBe("unresolved_recorded");
    expect(previewOnly.files).toEqual([{ path: "src/a.ts", unresolvedOccurrences: null, specifierPreview: "./gone.js" }]);
    expect(previewOnly.occurrenceCountIsLowerBound).toBe(true);
  });

  it("does not fabricate unresolved counts for resolved-only or external-only files", () => {
    // Like the real scanner, which records an explicit zero for files whose imports all resolved or are external.
    const ev = evidence(buildGraphAgentContextPack(graphWith([
      file("src/a.ts", { scannerImportCount: 2, scannerUnresolvedDependencyCount: 0 }),
      file("src/b.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: 0, scannerExternalDependencyCount: 1, scannerExternalDependencies: "zod" }),
    ]), {}))!;
    expect(ev.status).toBe("no_unresolved_recorded");
    expect(ev.unresolvedOccurrenceCount).toBe(0);
    expect(ev.occurrenceCountIsLowerBound).toBe(false);
    expect(ev.files).toEqual([]);
    expect(ev.unknownFiles).toEqual([]);
    expect(JSON.stringify(ev)).not.toContain("zod");
  });

  it("keeps known unresolved occurrences and visibly qualifies them with an unknown-count file (JSON, Markdown, budget)", () => {
    const pack = buildGraphAgentContextPack(graphWith([
      file("src/a.ts", { scannerImportCount: 2, scannerUnresolvedDependencyCount: 2 }),
      file("src/b.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: "bad" as never }),
    ]), {});
    const ev = evidence(pack)!;
    expect(ev.status).toBe("unresolved_recorded");
    expect(ev.unresolvedOccurrenceCount).toBe(2);
    expect(ev.occurrenceCountIsLowerBound).toBe(true);
    expect(ev.filesWithUnresolved).toBe(1);
    expect(ev.files).toEqual([{ path: "src/a.ts", unresolvedOccurrences: 2 }]);
    expect(ev.filesWithUnknownResult).toBe(1);
    expect(ev.unknownFiles).toEqual([{ path: "src/b.ts", reason: "invalid_unresolved_count" }]);
    expect(pack.coverageWarnings?.some((w) => w.code === "unresolved_dependencies_recorded")).toBe(true);
    expect(pack.coverageWarnings?.some((w) => w.code === "dependency_result_unknown")).toBe(true);
    const markdown = renderGraphAgentContextMarkdown(pack);
    const section = markdown.split("## Dependency resolution evidence")[1]!.split("\n## ")[0]!;
    expect(section).toMatch(/2\+ unresolved/);
    expect(section).toContain("src/b.ts");
    expect(section).toMatch(/unknown/i);

    // Under budget pressure the per-file detail may go, but the qualification and unknown count stay.
    const many = Array.from({ length: 12 }, (_, index) =>
      file(`src/deep/module/path/number${index}.ts`, { scannerImportCount: 1, scannerUnresolvedDependencyCount: 2, scannerUnresolvedDependencies: `./missing/${"x".repeat(120)}${index}.js` }));
    // Budget 2000 cannot hold the protected content: an explicit budget error, not an oversized pack.
    // The same pressure is then applied at the largest budget that still requires all detail trimming.
    const tight = packAtTrimmedSize(graphWith([
      ...many,
      file("src/unknown/one.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: "bad" as never }),
      file("src/unknown/two.ts", { scannerImportCount: 1 }),
    ]), { goal: "module" });
    const tightEv = evidence(tight)!;
    expect(tightEv.unresolvedOccurrenceCount).toBe(24);
    expect(tightEv.occurrenceCountIsLowerBound).toBe(true);
    expect(tightEv.filesWithUnknownResult).toBe(2);
    expect(tightEv.unknownFiles.length + tightEv.unknownOmittedFileCount + tightEv.unknownDetailOmittedByBudget).toBe(2);
    expect(tight.coverageWarnings?.some((w) => w.code === "dependency_result_unknown")).toBe(true);
    const tightMarkdown = renderGraphAgentContextMarkdown(tight);
    expect(tightMarkdown).toMatch(/24\+ unresolved/);
    expect(tightMarkdown).toMatch(/2 file\(s\) with dependency metadata but no usable unresolved count/);
  });

  it("distinguishes a missing unresolved observation (import count only) from an explicit zero", () => {
    const importOnly = buildGraphAgentContextPack(graphWith([file("src/a.ts", { scannerImportCount: 1 })]), {});
    const ev = evidence(importOnly)!;
    expect(ev.status).toBe("unknown");
    expect(ev.filesWithRecordedZero).toBe(0);
    expect(ev.unknownFiles).toEqual([{ path: "src/a.ts", reason: "missing_unresolved_count" }]);
    expect(ev.filesWithInvalidMetadata).toBe(0);
    const markdown = renderGraphAgentContextMarkdown(importOnly);
    expect(markdown).not.toMatch(/no unresolved relative imports recorded/i);
    expect(markdown).toMatch(/resolution (state )?(is )?unknown/i);

    const mixed = evidence(buildGraphAgentContextPack(graphWith([
      file("src/a.ts", { scannerImportCount: 1 }),
      file("src/z.ts", { scannerImportCount: 3, scannerUnresolvedDependencyCount: 0 }),
    ]), {}))!;
    expect(mixed.status).toBe("unknown");
    expect(mixed.filesWithRecordedZero).toBe(1);
    expect(mixed.filesWithUnknownResult).toBe(1);
    expect(mixed.occurrenceCountIsLowerBound).toBe(true);

    // A graph with no dependency metadata at all (legacy, or no imports) is unknown overall, without per-file defects.
    const legacyPack = buildGraphAgentContextPack(graphWith([file("src/a.ts"), file("src/b.ts"), file("src/c.ts")]), {});
    const legacy = evidence(legacyPack)!;
    expect(legacy.status).toBe("not_recorded");
    expect(legacy.filesWithUnknownResult).toBe(0);
    expect(legacy.unknownFiles).toEqual([]);
    expect(legacyPack.coverageWarnings ?? []).toEqual([]);
  });

  it("redacts POSIX and Windows absolute node paths without merging distinct files", () => {
    const graph: UnifiedCodeGraph = {
      ...graphWith([
        file("/home/alice/project/src/a.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: 1 }),
        file("/home/alice/other1/lib/x.ts", { scannerImportCount: 2, scannerUnresolvedDependencyCount: 2 }),
        file("/home/alice/other2/lib/x.ts", { scannerImportCount: 3, scannerUnresolvedDependencyCount: 3 }),
        file("C:\\Users\\alice\\proj\\src\\w.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: 1 }),
        file("src/rel.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: 1 }),
        file("/home/alice/other3/lib/q.ts", { scannerImportCount: 1 }),
      ]),
      workspaceRoot: "/home/alice/project",
    };
    const pack = buildGraphAgentContextPack(graph, { redactRoot: true });
    const ev = evidence(pack)!;
    const json = JSON.stringify(ev);
    const markdown = renderGraphAgentContextMarkdown(pack).split("## Dependency resolution evidence")[1]!.split("\n## ")[0]!;
    for (const leaked of ["alice", "/home/", "home/alice", "other1", "other2", "other3", "project/src", "Users"]) {
      expect(json, leaked).not.toContain(leaked);
      expect(markdown, leaked).not.toContain(leaked);
    }
    expect(ev.filesWithUnresolved).toBe(5);
    expect(ev.unresolvedOccurrenceCount).toBe(8);
    const paths = ev.files.map((entry: { path: string; unresolvedOccurrences: number }) => [entry.path, entry.unresolvedOccurrences]);
    expect(paths).toEqual(expect.arrayContaining([
      ["<workspace>/src/a.ts", 1],
      ["<home>/lib/x.ts", 3],
      ["<home>/lib/x.ts", 2],
      ["src/rel.ts", 1],
    ]));
    expect(ev.files.filter((entry: { path: string }) => entry.path === "<home>/lib/x.ts")).toHaveLength(2);
    expect(ev.unknownFiles).toEqual([{ path: "<home>/lib/q.ts", reason: "missing_unresolved_count" }]);
    const reversed = evidence(buildGraphAgentContextPack({ ...graph, nodes: [...graph.nodes].reverse() }, { redactRoot: true }));
    expect(reversed).toEqual(ev);
  });

  it("counts a file once across duplicate projections and ignores symbol nodes", () => {
    const meta = { scannerImportCount: 2, scannerUnresolvedDependencyCount: 2, scannerUnresolvedDependencies: "./x.js" };
    const ev = evidence(buildGraphAgentContextPack(graphWith([
      file("src/a.ts", meta),
      { ...file("src/a.ts", meta), id: "file:dup:src/a.ts" },
      file("./src\\a.ts", meta, "test"),
      { id: "sym:a", kind: "symbol", label: "a", path: "src/a.ts", metadata: meta },
    ]), {}))!;
    expect(ev.filesWithUnresolved).toBe(1);
    expect(ev.unresolvedOccurrenceCount).toBe(2);
    expect(ev.files).toHaveLength(1);
  });

  it("orders detail deterministically, caps it, and reports the omission", () => {
    const nodes = Array.from({ length: 12 }, (_, index) =>
      file(`src/m${String(index).padStart(2, "0")}.ts`, { scannerImportCount: 1, scannerUnresolvedDependencyCount: (index % 3) + 1, scannerUnresolvedDependencies: `./gone${index}.js` }));
    const forward = evidence(buildGraphAgentContextPack(graphWith(nodes), {}))!;
    const reversed = evidence(buildGraphAgentContextPack(graphWith([...nodes].reverse()), {}))!;
    expect(reversed).toEqual(forward);
    expect(forward.files).toHaveLength(8);
    expect(forward.omittedFileCount).toBe(4);
    expect(forward.filesWithUnresolved).toBe(12);
    expect(forward.unresolvedOccurrenceCount).toBe(24);
    const counts = forward.files.map((entry: { unresolvedOccurrences: number }) => entry.unresolvedOccurrences);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
  });

  it("keeps the summary and a truthful omission marker under budget pressure (JSON and Markdown)", () => {
    const nodes = Array.from({ length: 12 }, (_, index) =>
      file(`src/deep/module/path/number${index}.ts`, { scannerImportCount: 1, scannerUnresolvedDependencyCount: 2, scannerUnresolvedDependencies: `./missing/${"x".repeat(120)}${index}.js` }));
    const pack = packAtTrimmedSize(graphWith(nodes), { goal: "module" });
    const ev = evidence(pack)!;
    expect(ev.status).toBe("unresolved_recorded");
    expect(ev.filesWithUnresolved).toBe(12);
    expect(ev.unresolvedOccurrenceCount).toBe(24);
    expect(ev.files.length + ev.omittedFileCount + ev.detailOmittedByBudget).toBe(12);
    expect(ev.detailOmittedByBudget).toBeGreaterThan(0);
    expect(pack.coverageWarnings?.some((w) => w.code === "unresolved_dependencies_recorded")).toBe(true);
    const markdown = renderGraphAgentContextMarkdown(pack);
    expect(markdown).toMatch(/24 unresolved/);
    expect(markdown).toMatch(/omitted/i);
  });

  it("sanitizes hostile preview/path text in JSON and Markdown and never hides evidence behind an empty-risk message", () => {
    const hostile = "./a`b`.js, C:\\Users\\demo\\project\\secret\\x.js, Bearer abcdefghijklmnop, [x](javascript:alert(1))\n# injected heading";
    const pack = buildGraphAgentContextPack(graphWith([
      file("src/`evil`\nname.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: 1, scannerUnresolvedDependencies: hostile }),
    ]), { redactRoot: true });
    const json = JSON.stringify(evidence(pack));
    expect(json).not.toContain("C:\\\\Users\\\\demo\\\\project");
    expect(json).not.toContain("abcdefghijklmnop");
    expect(json).not.toContain("\\n");
    const markdown = renderGraphAgentContextMarkdown(pack);
    expect(markdown).not.toContain("C:\\Users\\demo\\project");
    expect(markdown).not.toMatch(/^# injected heading/m);
    const section = markdown.split("## Dependency resolution evidence")[1]!.split("\n## ")[0]!;
    for (const line of section.split("\n")) {
      expect((line.match(/`/g) ?? []).length % 2, line).toBe(0);
    }
    expect(markdown).not.toContain("No active risks flagged.");
    expect(markdown).toMatch(/not an exact list/i);
    expect(markdown).not.toMatch(/missing file|runtime failure/i);
  });

  it("keeps the ordinary empty-risk message when nothing unresolved is recorded", () => {
    const pack = buildGraphAgentContextPack(graphWith([file("src/a.ts", { scannerImportCount: 1, scannerUnresolvedDependencyCount: 0 })]), {});
    const markdown = renderGraphAgentContextMarkdown(pack);
    expect(markdown).toContain("## Dependency resolution evidence");
    expect(markdown).toMatch(/no unresolved relative imports recorded/i);
    expect(markdown).toMatch(/not a completeness certificate/i);
    expect(pack.coverageWarnings?.some((w) => w.code === "unresolved_dependencies_recorded") ?? false).toBe(false);
  });
});
