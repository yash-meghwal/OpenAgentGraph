/**
 * Unit rules of the context-weighted visible-term matcher (graphContextTermMatch.ts). Inputs are invented and frozen; every
 * expected token set, document frequency and weight is written out by hand from the documented rules
 * (weight = round(5 * (1 + ln((N + 1) / (df + 1)))) for df > 0, name factor 2, directory factor 1).
 */
import { describe, expect, it } from "vitest";
import type { UnifiedCodeGraphNode } from "./codeGraph.js";
import {
  buildContextTermIndex,
  CONTEXT_DISPLAY_KIND_ANNOTATIONS,
  contextNodeRepresentation,
  contextPathRepresentation,
  contextTermWeight,
  foldContextTerm,
  scoreContextNode,
  scoreContextPath,
  splitIdentifierComponents,
  stripDisplayKindAnnotation,
  weighContextTerms,
} from "./graphContextTermMatch.js";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function file(id: string, path: string, extra: Partial<UnifiedCodeGraphNode> = {}): UnifiedCodeGraphNode {
  return { id, kind: "code_file", label: path.split(/[\\/]/).pop()!, path, ...extra };
}

const sorted = (values: Iterable<string>) => [...values].sort();

describe("T1 identifier splitting, whole aliases and display-kind annotations", () => {
  const CASES: Array<[string, string[]]> = [
    ["HTTPServer2Gateway", ["http", "server", "2", "gateway"]],
    ["XMLHttpRequest", ["xml", "http", "request"]],
    ["base64Encode", ["base", "64", "encode"]],
    ["shouldBypassProxy", ["should", "bypass", "proxy"]],
    ["IOError", ["io", "error"]],
    ["v2", ["v", "2"]],
    ["ALLCAPS", ["allcaps"]],
    ["already", ["already"]],
  ];
  for (const [run, expected] of CASES) {
    it(`${run} -> ${expected.join(", ")}`, () => {
      expect(splitIdentifierComponents(run)).toEqual(expected);
      expect(splitIdentifierComponents(run)).toEqual(splitIdentifierComponents(run));
    });
  }

  it("paths split into directory and basename-stem tokens; snake/kebab runs split; the extension is not a token", () => {
    const representation = contextPathRepresentation("src/http_client/retry-policy.ts");
    expect(sorted(representation.directory)).toEqual(["client", "http", "src"]);
    expect(sorted(representation.name)).toEqual(["policy", "retry"]);
    expect(representation.pathSequences).toEqual([["src", "http", "client", "retry", "policy", "ts"]]);
    expect(representation.labelSequences).toEqual([]);
  });

  it("a compound label keeps its whole identifier beside its components", () => {
    const representation = contextNodeRepresentation(
      { id: "sym:auth", kind: "symbol", label: "AuthController (class)", path: "src/auth/AuthController.ts" }
    );
    expect(sorted(representation.name)).toEqual(["auth", "authcontroller", "controller"]);
    expect(sorted(representation.directory)).toEqual(["auth", "src"]);
    expect(representation.labelSequences).toEqual([["authcontroller"]]);
  });

  it("strips only one known trailing display-kind annotation", () => {
    expect(stripDisplayKindAnnotation("roundLedgerTotals (function)")).toBe("roundLedgerTotals");
    expect(stripDisplayKindAnnotation("Ledger rounding rules (doc_section)")).toBe("Ledger rounding rules");
    expect(stripDisplayKindAnnotation("default (export)")).toBe("default");
    expect(stripDisplayKindAnnotation("Setup (advanced)")).toBe("Setup (advanced)");
    expect(stripDisplayKindAnnotation("Parser (Function)")).toBe("Parser (Function)");
    expect(stripDisplayKindAnnotation("(class)")).toBe("(class)");
  });
});

describe("T2 no substring credit", () => {
  it("pin, not and port do not match inside typing, notification or export; pin matches pinRegistry", () => {
    const nodes = deepFreeze([file("file:typing", "src/ui/typingHelpers.ts"), file("file:relay", "src/alerts/notificationRelay.ts"),
      file("file:export", "src/core/exportMap.ts"), file("file:pin", "src/core/pinRegistry.ts")]);
    const index = buildContextTermIndex(nodes);
    expect(index.fileCount).toBe(4);
    expect(["pin", "not", "port", "export", "notification"].map((term) => index.documentFrequency(term))).toEqual([1, 0, 0, 1, 1]);
    const weights = weighContextTerms(index, ["pin", "not", "port"]);
    // N = 4, df(pin) = 1: weight round(5 * (1 + ln(5 / 2))) = 10; name factor 2.
    expect(weights.map((term) => [term.term, term.documentFrequency, term.weight])).toEqual([["pin", 1, 10], ["not", 0, 0], ["port", 0, 0]]);
    expect(nodes.map((node) => scoreContextNode(index, node, weights).score)).toEqual([0, 0, 0, 20]);
  });
});

describe("T3 internal fields earn nothing", () => {
  it("node IDs, kinds, scanner and project names, metadata and doc tags are not evidence", () => {
    const nodes = deepFreeze([
      file("node:code-scan:file:ledger-engine", "src/core/engine.ts", {
        scannerId: "ledger", projectType: "ledger",
        metadata: { scannerUnresolvedDependencies: "./ledger/totals.js", note: "ledger code scan" },
      }),
      file("file:totals", "src/ledger/totals.ts"),
      { id: "docsec:overview", kind: "doc_section", label: "Overview (doc_section)", path: "docs/guide.md", metadata: { scannerDocTags: "ledger" } },
    ] as UnifiedCodeGraphNode[]);
    const index = buildContextTermIndex(nodes);
    expect(index.fileCount).toBe(3);
    const weights = weighContextTerms(index, ["ledger", "node", "code", "scan", "file", "section"]);
    // Only the totals directory carries "ledger": df 1 of 3, weight round(5 * (1 + ln(4 / 2))) = 8, directory factor 1.
    expect(weights.map((term) => term.weight)).toEqual([8, 0, 0, 0, 0, 0]);
    expect(nodes.map((node) => scoreContextNode(index, node, weights).score)).toEqual([0, 8, 0]);
  });
});

describe("T4 document frequency counts distinct files", () => {
  it("many symbols and separator/dot aliases of one path count once; case-distinct paths are different files", () => {
    const entries = "src/ledger/entries.ts";
    const nodes = deepFreeze([
      file("file:entries", entries),
      ...Array.from({ length: 30 }, (_, index): UnifiedCodeGraphNode => ({
        id: `sym:entry-${index + 1}`, kind: "symbol", label: `ledgerEntry${String(index + 1).padStart(2, "0")} (function)`, path: entries,
      })),
      file("file:entries-backslash", "src\\ledger\\entries.ts"), file("file:entries-dot", "./src/ledger/entries.ts"),
      file("file:entries-case", "src/Ledger/Entries.ts"), file("file:panel", "src/ui/panel.ts"), file("file:engine", "src/core/engine.ts"),
    ]);
    const index = buildContextTermIndex(nodes);
    expect(index.fileCount).toBe(4);
    expect(index.documentFrequency("ledger")).toBe(2);
    // "entries" folds to "entrie" on both sides; "entry" (the symbols' component) is a different word.
    expect(index.documentFrequency("entries")).toBe(2);
    expect(index.documentFrequency("entry")).toBe(1);
  });

  it("weights are fixed integers that never increase with df; df 0 and an empty corpus give 0", () => {
    const weights = Array.from({ length: 10 }, (_, index) => contextTermWeight(index + 1, 10));
    expect(weights).toEqual([14, 11, 10, 9, 8, 7, 7, 6, 5, 5]);
    for (let index = 1; index < weights.length; index += 1) expect(weights[index]!).toBeLessThanOrEqual(weights[index - 1]!);
    expect(weights.every((weight) => Number.isInteger(weight))).toBe(true);
    expect(contextTermWeight(0, 10)).toBe(0);
    expect(contextTermWeight(3, 0)).toBe(0);
  });

  it("a term matching a node's label, stem and directory counts once, with its best factor", () => {
    const nodes = deepFreeze([{ id: "sym:lattice", kind: "symbol", label: "lattice (function)", path: "src/lattice/lattice.ts" }] as UnifiedCodeGraphNode[]);
    const index = buildContextTermIndex(nodes);
    // N = 1, df = 1: weight round(5 * (1 + ln(2 / 2))) = 5, name factor 2, once.
    expect(scoreContextNode(index, nodes[0]!, weighContextTerms(index, ["lattice"]))).toEqual({ score: 10, matchedTerms: 1 });
  });

  it("the index is immutable and never mutates its input; an unindexed node is represented on demand", () => {
    const nodes = deepFreeze([file("file:panel", "src/ui/panel.ts")]);
    const before = JSON.stringify(nodes);
    const index = buildContextTermIndex(nodes);
    expect(Object.isFrozen(index)).toBe(true);
    expect(JSON.stringify(nodes)).toBe(before);
    const other = file("file:panel-copy", "src/ui/panel.ts");
    expect(sorted(index.representationOf(other).name)).toEqual(["panel"]);
  });
});

describe("T5 one plural fold, on both sides", () => {
  it("drops one trailing s from words longer than three letters that do not end in ss", () => {
    expect(["alerts", "tests", "class", "access", "bus", "is", "status", "news"].map(foldContextTerm))
      .toEqual(["alert", "test", "class", "access", "bus", "is", "statu", "new"]);
  });

  it("terms are de-duplicated after folding (tests, test and TEST are one logical term)", () => {
    const index = buildContextTermIndex(deepFreeze([file("file:test", "test/unit/sample.test.ts")]));
    expect(weighContextTerms(index, ["tests", "test", "TEST"]).map((term) => term.term)).toEqual(["test"]);
  });
});

describe("T6 filename and path phrases", () => {
  const nodes = deepFreeze([
    file("file:io", "src/net/io.ts"), file("file:audio", "src/media/audio.ts"), file("file:version", "src/core/version.ts"),
    file("file:notes", "lib/io/ts/notes.md"), file("file:lib-io", "lib/io.ts"),
    { id: "sym:load", kind: "symbol", label: "config.load (method)", path: "src/app/loader.ts" },
    { id: "sym:reverse", kind: "symbol", label: "load.config (method)", path: "src/app/saver.ts" },
  ] as UnifiedCodeGraphNode[]);
  const index = buildContextTermIndex(nodes);

  it("a filename phrase matches suffix-aligned paths only, never by a bare extension or a substring", () => {
    expect(index.documentFrequency("io ts")).toBe(2);
    // A bare extension is no token of a .ts file; "ts" occurs only as the directory segment of lib/io/ts/notes.md.
    expect(index.documentFrequency("ts")).toBe(1);
    const bare = weighContextTerms(index, ["ts"]);
    expect(["src/net/io.ts", "lib/io.ts", "src/media/audio.ts"].map((path) => scoreContextPath(path, bare).matchedTerms)).toEqual([0, 0, 0]);
    const weights = weighContextTerms(index, ["io ts"]);
    expect(["src/net/io.ts", "lib/io.ts", "src/media/audio.ts", "src/core/version.ts", "lib/io/ts/notes.md"]
      .map((path) => scoreContextPath(path, weights).matchedTerms)).toEqual([1, 1, 0, 0, 0]);
  });

  it("a rooted phrase matches the relative path it ends with", () => {
    expect(index.documentFrequency("c work repo src net io ts")).toBe(1);
    const weights = weighContextTerms(index, ["c work repo src net io ts"]);
    expect(scoreContextPath("src/net/io.ts", weights).matchedTerms).toBe(1);
    expect(scoreContextPath("lib/io.ts", weights).matchedTerms).toBe(0);
  });

  it("a non-path label matches a contiguous phrase in order", () => {
    const weights = weighContextTerms(index, ["config load"]);
    expect(scoreContextNode(index, nodes[5]!, weights).matchedTerms).toBe(1);
    expect(scoreContextNode(index, nodes[6]!, weights).matchedTerms).toBe(0);
  });
});

describe("T7 exposed matching data is read-only at runtime", () => {
  it("mutation attempts on an indexed node's name and directory data are rejected; df, matching and score are unchanged", () => {
    const nodes = deepFreeze([file("file:pin", "src/core/pinRegistry.ts"), file("file:typing", "src/ui/typingHelpers.ts")]);
    const index = buildContextTermIndex(nodes);
    const terms = ["pin", "core", "typing"];
    // N = 2, df 1 each: weight round(5 * (1 + ln(3 / 2))) = 7. pinRegistry: pin as a name (14) + core as a directory (7).
    const expectedScores = [{ score: 21, matchedTerms: 2 }, { score: 14, matchedTerms: 1 }];
    expect(terms.map((term) => index.documentFrequency(term))).toEqual([1, 1, 1]);
    expect(nodes.map((node) => scoreContextNode(index, node, weighContextTerms(index, terms)))).toEqual(expectedScores);

    const representation = index.representationOf(nodes[0]!);
    const name = representation.name as unknown as Set<string>;
    const directory = representation.directory as unknown as Set<string>;
    expect("add" in name || "delete" in name || "clear" in name).toBe(false);
    expect(() => Set.prototype.add.call(name, "typing")).toThrow(TypeError);
    expect(() => Set.prototype.delete.call(name, "pin")).toThrow(TypeError);
    expect(() => Set.prototype.clear.call(directory)).toThrow(TypeError);
    expect(Reflect.set(name, "has", () => true)).toBe(false);
    expect(Reflect.set(directory, "size", 0)).toBe(false);
    expect(Reflect.set(representation, "name", new Set(["typing"]))).toBe(false);
    expect(() => (representation.pathSequences[0] as string[]).push("typing")).toThrow(TypeError);
    const listed = [...representation.name];
    listed.push("typing");

    expect(index.representationOf(nodes[0]!)).toBe(representation);
    expect(sorted(representation.name)).toEqual(["pin", "pinregistry", "registry"]);
    expect(sorted(representation.directory)).toEqual(["core", "src"]);
    expect([representation.name.size, representation.name.has("typing"), representation.directory.has("core")]).toEqual([3, false, true]);
    expect(terms.map((term) => index.documentFrequency(term))).toEqual([1, 1, 1]);
    expect(nodes.map((node) => scoreContextNode(index, node, weighContextTerms(index, terms)))).toEqual(expectedScores);
  });

  it("the exported display-kind lookup has no mutators and cannot change annotation stripping", () => {
    const lookup = CONTEXT_DISPLAY_KIND_ANNOTATIONS as unknown as Set<string>;
    expect(CONTEXT_DISPLAY_KIND_ANNOTATIONS.size).toBe(21);
    expect(() => Set.prototype.add.call(lookup, "advanced")).toThrow(TypeError);
    expect(() => Set.prototype.delete.call(lookup, "function")).toThrow(TypeError);
    expect(() => Set.prototype.clear.call(lookup)).toThrow(TypeError);
    expect(Reflect.set(lookup, "has", () => true)).toBe(false);
    expect([CONTEXT_DISPLAY_KIND_ANNOTATIONS.size, CONTEXT_DISPLAY_KIND_ANNOTATIONS.has("advanced"), CONTEXT_DISPLAY_KIND_ANNOTATIONS.has("function")])
      .toEqual([21, false, true]);
    expect(stripDisplayKindAnnotation("Setup (advanced)")).toBe("Setup (advanced)");
    expect(stripDisplayKindAnnotation("roundLedgerTotals (function)")).toBe("roundLedgerTotals");
  });
});
