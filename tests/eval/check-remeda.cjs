// Evaluator only. Run in a separate process against a disposable snapshot.
// Use the existing TypeScript compiler just for transpilation, not type checking.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const [task, root] = process.argv.slice(2);
const src = path.resolve(root, task === "remeda-1001" ? "src" : "packages/remeda/src");
require.extensions[".ts"] = (mod, file) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  mod._compile(outputText, file);
};
const api = (name) => require(path.join(src, name + ".ts"))[name];

const checks = {
  "remeda-1049"() {
    const count = api("countBy"), group = api("groupBy");
    const keys = ["valueOf", "toString", "valueOf", undefined];
    for (const name of ["valueOf", "toString", "hasOwnProperty"]) {
      const values = [name, "a", undefined, name];
      assert.deepEqual(count(values, x => x), { [name]: 2, a: 1 });
      assert.deepEqual(group(values, x => x), { [name]: [name, name], a: ["a"] });
    }
    assert.deepEqual(count(x => x)(keys), { valueOf: 2, toString: 1 });
    assert.deepEqual(group(x => x)(keys), { valueOf: ["valueOf", "valueOf"], toString: ["toString"] });
  },
  "remeda-1055"() {
    const round = api("round"), floor = api("floor"), ceil = api("ceil");
    assert.equal(round(2.135, 2), 2.14);
    assert.equal(round(2)(1.005), 1.01);
    assert.equal(floor(1.15, 2), 1.15);
    assert.equal(ceil(0.07, 2), 0.07);
    assert.equal(round(155, -1), 160);
    assert.equal(ceil(Infinity, 1), Infinity);
    assert.ok(Number.isNaN(floor(NaN, 2)));
  },
  async "remeda-1139"() {
    const clone = api("clone");
    const file = new File(["notes"], "data.txt", { type: "text/plain", lastModified: 42 });
    const original = { file, entries: new Map([["count", { n: 4 }]]), callback: () => 2 };
    original.self = original;
    const copy = clone(original);
    assert.notEqual(copy, original);
    assert.equal(copy.self, copy);
    assert.equal(copy.callback, original.callback);
    assert.notEqual(copy.file, file);
    assert.equal(copy.file.name, file.name);
    assert.equal(copy.file.type, file.type);
    assert.equal(copy.file.lastModified, 42);
    assert.equal(await copy.file.text(), "notes");
    assert.deepEqual(copy.entries, original.entries);
    copy.entries.get("count").n++;
    assert.equal(original.entries.get("count").n, 4);
  },
  "remeda-1001"() {
    const unique = api("uniqueWith");
    const equal = (a, b) => a.key != null && a.key === b.key;
    const items = [{ note: 1 }, { key: 42 }, { note: 2 }, { key: 42, note: 3 }];
    assert.deepEqual(unique(items, equal), items.slice(0, 3));
    assert.deepEqual(unique(equal)(items), items.slice(0, 3));
    assert.deepEqual(unique([1, 1, 2], () => false), [1, 1, 2]);
    assert.deepEqual(unique([3, 1, 3], Object.is), [3, 1]);
  },
};

if (!Object.hasOwn(checks, task)) throw new Error("Unknown task");
Promise.resolve(checks[task]()).then(() => console.log("PASS", task));
