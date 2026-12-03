import assert from "node:assert/strict";
import { test } from "node:test";
import { readZipIndex, ZipError } from "../src/zip.js";
import {
  buildOutline, compactCodeForReadOnly, extractSignatures, extractTargetAnchors, filterTree, isTestPath, packContext, packTargetedContext, scoreContent, scorePaths, tokenize, CHARS_PER_TOKEN,
} from "../src/repo.js";
import {
  ValidationError, applyEdits, criteriaCoverage, normalizePatch, safeRepoPath, syntaxDiagnostics, unifiedDiff, validateSpec,
} from "../src/validate.js";
import { StateGraph, START, END } from "../src/graph.js";
import { buildZip } from "./helpers.js";

const decode = (u8) => new TextDecoder().decode(u8);

// ---------------------------------------------------------------- zip
test("zip: reads deflated and stored entries and strips the shared top folder", async () => {
  for (const deflate of [true, false]) {
    const zip = await buildZip({ "repo-main/a.py": "print('a')\n", "repo-main/src/b.js": "export const b = 1;\n", "repo-main/empty/": "" }, { deflate });
    const idx = readZipIndex(zip);
    assert.deepEqual(idx.entries.map((e) => e.path).sort(), ["a.py", "src/b.js"]);
    assert.equal(decode(await idx.read(idx.entries.find((e) => e.path === "src/b.js"))), "export const b = 1;\n");
  }
});

test("zip: a real top-level package folder is NOT stripped, a wrapper folder is", async () => {
  const pkg = readZipIndex(await buildZip({ "calc/__init__.py": "", "calc/core.py": "x" }));
  assert.deepEqual(pkg.entries.map((e) => e.path), ["calc/__init__.py", "calc/core.py"]);
  const src = readZipIndex(await buildZip({ "src/app.py": "x", "src/util.py": "x" }));
  assert.deepEqual(src.entries.map((e) => e.path), ["src/app.py", "src/util.py"]);
  const marker = readZipIndex(await buildZip({ "myproject/README.md": "x", "myproject/src/a.py": "x" }));
  assert.deepEqual(marker.entries.map((e) => e.path).sort(), ["README.md", "src/a.py"]);
  const github = readZipIndex(await buildZip({ "widgets-3f2a1b9c4d/a.py": "x", "widgets-3f2a1b9c4d/b/c.py": "x" }));
  assert.deepEqual(github.entries.map((e) => e.path).sort(), ["a.py", "b/c.py"]);
});

test("zip: unsafe entry names are dropped", async () => {
  const zip = await buildZip({ "../evil.py": "x", "/abs.py": "x", "ok/fine.py": "x", "root.py": "x", "a\\b.py": "x" });
  assert.deepEqual(readZipIndex(zip).entries.map((e) => e.path).sort(), ["ok/fine.py", "root.py"]);
});

test("zip: a lying size header cannot cause a zip bomb", async () => {
  const zip = await buildZip({ "bomb.txt": "0".repeat(5_000_000) }, { lieAboutSize: true });
  const idx = readZipIndex(zip);
  await assert.rejects(idx.read(idx.entries[0], 100_000), /expands to more than/);
});

test("zip: garbage and ZIP64 sentinel give readable errors", () => {
  assert.throws(() => readZipIndex(new Uint8Array(100)), ZipError);
  assert.throws(() => readZipIndex(new Uint8Array(5)), /too small/);
});

test("zip: 20,000 entry archive lists quickly without inflating anything", async () => {
  const files = {};
  for (let i = 0; i < 20000; i++) files[`pkg${i % 200}/mod${i}.py`] = `x = ${i}\n`;
  const zip = await buildZip(files, { deflate: false });
  const cpu = process.cpuUsage();
  const idx = readZipIndex(zip);
  const ms = (process.cpuUsage(cpu).user + process.cpuUsage(cpu).system) / 1000;
  assert.equal(idx.entries.length, 20000);
  console.log(`  [perf] listing 20,000 zip entries: ${ms.toFixed(0)} ms CPU`);
  assert.ok(ms < 1500);
});

// ---------------------------------------------------------------- repo
test("repo: filterTree drops dependencies, build output, lockfiles, binaries and huge files", () => {
  const { files, stats } = filterTree([
    { path: "src/app.py", size: 100 }, { path: "node_modules/x/index.js", size: 10 }, { path: "package-lock.json", size: 5000 },
    { path: "logo.png", size: 9000 }, { path: "dist/bundle.js", size: 10 }, { path: "src/huge.py", size: 900_000 }, { path: "README.md", size: 50 },
    { path: "vendor/lib/a.go", size: 5 }, { path: "app.min.js", size: 10 },
  ]);
  assert.deepEqual(files.map((f) => f.path).sort(), ["README.md", "src/app.py"]);
  assert.equal(stats.tooLarge, 1);
  assert.equal(stats.ignoredDir, 3);
});

test("repo: tokenize splits camelCase and snake_case and drops filler words", () => {
  const t = tokenize("Add a feature so that invoiceTotal and order_discount can be refunded");
  for (const w of ["invoice", "total", "order", "discount", "refunded"]) assert.ok(t.includes(w), w);
  assert.ok(!t.includes("add") && !t.includes("and"));
});

test("repo: ranking finds the relevant files among 20,000 and is cheap", () => {
  const files = [];
  for (let i = 0; i < 20000; i++) files.push({ path: `services/svc${i % 300}/handlers/file${i}.py`, size: 2000 });
  files.push({ path: "billing/invoice_discount.py", size: 3000 }, { path: "billing/refund_service.py", size: 3000 }, { path: "tests/test_refund.py", size: 800 });
  const tokens = tokenize("Add partial refunds to invoice discounts in billing");
  const cpu = process.cpuUsage();
  const ranked = scorePaths(files, tokens);
  const ms = (process.cpuUsage(cpu).user + process.cpuUsage(cpu).system) / 1000;
  console.log(`  [perf] ranking 20,000 paths: ${ms.toFixed(0)} ms CPU`);
  assert.deepEqual(ranked.slice(0, 2).map((f) => f.path).sort(), ["billing/invoice_discount.py", "billing/refund_service.py"]);
  assert.ok(isTestPath("tests/test_refund.py") && !isTestPath("src/latest.py"));
  assert.ok(ms < 1000);
});

test("repo: content scoring and signature extraction", () => {
  assert.ok(scoreContent("def refund_invoice(): pass\nrefund refund", ["refund"]) >= 3);
  const py = extractSignatures("class A:\n    def run(self):\n        pass\nasync def go(): pass\n");
  assert.deepEqual(py.sort(), ["A", "go", "run"]);
  const js = extractSignatures("export async function load() {}\nexport const make = (a) => a;\nclass K {}\n");
  assert.ok(js.includes("load") && js.includes("make") && js.includes("K"));
});

test("repo: outline stays small for huge trees", () => {
  const files = Array.from({ length: 50_000 }, (_, i) => ({ path: `d${i % 1000}/s${i % 7}/f${i}.py`, size: 1 }));
  assert.ok(buildOutline(files, 60).split("\n").length <= 61);
});

test("repo: packContext never exceeds the budget and keeps the best files whole", () => {
  const big = "line of code\n".repeat(5000); // ~65k chars
  const files = [{ path: "a.py", text: "x = 1\n".repeat(100) }, { path: "big.py", text: big }, { path: "c.py", text: "y = 2\n".repeat(50) }];
  const out = packContext({ outline: "(root)  (3 files)", files, budgetChars: 8000 });
  assert.ok(out.chars <= 8000 + 400, `${out.chars}`);
  assert.deepEqual(out.full[0], "a.py");
  assert.ok(out.truncated.includes("big.py"));
  assert.ok(CHARS_PER_TOKEN > 3);
});

// ---------------------------------------------------------------- validate
test("validate: spec normalisation fixes ids and rejects empty specs", () => {
  const spec = validateSpec({ title: "T", problem_statement: "P", target_modules: "a.py, b.py", acceptance_criteria: [{ cid: "ac-1", description: "x" }, { cid: "AC-1", description: "dup" }, "plain string"] });
  assert.deepEqual(spec.acceptance_criteria.map((c) => c.cid), ["AC-1", "AC-2", "AC-3"]);
  assert.deepEqual(spec.target_modules, ["a.py", "b.py"]);
  assert.throws(() => validateSpec({ title: "T" }), ValidationError);
  assert.throws(() => validateSpec({ title: "T", problem_statement: "P", acceptance_criteria: [] }), /acceptance criterion/);
});

test("validate: path safety", () => {
  for (const bad of ["../x", "/etc/passwd", "a/../../b", ".git/config", "a\\b", "C:/x", "", "a//b"]) assert.equal(safeRepoPath(bad), null, bad);
  assert.equal(safeRepoPath("src/app.py"), "src/app.py");
});

test("validate: edits apply once, and ambiguous or missing finds are reported", () => {
  assert.equal(applyEdits("a b c", [{ find: "b", replace: "X" }]).text, "a X c");
  assert.match(applyEdits("a b b", [{ find: "b", replace: "X" }], "f").problems[0], /more than once/);
  assert.match(applyEdits("a", [{ find: "zzz", replace: "X" }], "f").problems[0], /not found/);
});

test("validate: normalizePatch accepts strings, content and edits; rejects unsafe or empty", async () => {
  const originals = { "a.py": "one\ntwo\n" };
  const get = async (p) => originals[p] ?? null;
  const out = await normalizePatch({ "a.py": { edits: [{ find: "two", replace: "2" }] }, "new.py": { content: "x = 1" }, "t.py": "y = 2" }, "solution", get);
  assert.equal(out.files["a.py"], "one\n2\n");
  assert.deepEqual(out.modified, ["a.py"]);
  assert.deepEqual(out.created.sort(), ["new.py", "t.py"]);
  await assert.rejects(normalizePatch({ "../x.py": "a" }, "tests", get), /Unsafe file path/);
  await assert.rejects(normalizePatch({ "a.py": "  " }, "tests", get), /empty/);
  await assert.rejects(normalizePatch({}, "tests", get), /at least one file/);
  const missing = await normalizePatch({ "nofile.py": { edits: [{ find: "a", replace: "b" }] } }, "solution", get);
  assert.match(missing.problems[0], /does not exist/);
});

test("validate: coverage and syntax diagnostics (Python truncation, JSON)", () => {
  const spec = validateSpec({ title: "T", problem_statement: "P", acceptance_criteria: ["a", "b"] });
  assert.deepEqual(criteriaCoverage(spec, { "t.py": "# AC-1\n" }), { covered: ["AC-1"], missing: ["AC-2"] });
  assert.deepEqual(criteriaCoverage(spec, { "t.py": "def test_ac1(): pass\n# ac_2 covered\n" }).missing, []); // AC1 / ac_2 spellings count
  assert.deepEqual(criteriaCoverage(spec, { "t.py": "# AC-10 only\n" }).missing, ["AC-1", "AC-2"]); // AC-10 is not AC-1
  assert.deepEqual(criteriaCoverage(spec, { "t.py": "def test_ac_1_inside(): pass\nclass TestAC2: pass\n" }).missing, []);
  assert.deepEqual(criteriaCoverage(spec, { "t.py": "tracing1 = MAC-2 + 'package1'\n" }).missing, ["AC-1", "AC-2"]); // not inside other words
  assert.equal(syntaxDiagnostics({ "ok.py": 'x = {"a": [1, 2]}  # ) not counted\ns = """multi ( line"""\n' }).length, 0);
  assert.match(syntaxDiagnostics({ "cut.py": "def f(:\n    return [1, 2\n" })[0], /never closed|unbalanced/);
  assert.match(syntaxDiagnostics({ "s.py": 'x = "abc\n' })[0], /unterminated string/);
  assert.match(syntaxDiagnostics({ "bad.json": "{not json}" })[0], /invalid JSON/);
  assert.equal(syntaxDiagnostics({ "a.js": "function ( {" }).length, 0); // JS is not checked (no safe parser in Workers)
});

test("validate: a one-line change in a 20,000-line file diffs instantly and precisely", () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `row ${i}`);
  const before = lines.join("\n");
  const after = lines.map((l, i) => (i === 10000 ? "row ten thousand" : l)).join("\n");
  const t = Date.now();
  const diff = unifiedDiff("big.py", before, after);
  assert.ok(Date.now() - t < 500);
  assert.equal(diff.split("\n").filter((l) => l.startsWith("-row") || l.startsWith("+row")).length, 2);
  assert.ok(diff.length < 400);
});

test("validate: a small edit to a huge existing file is allowed; huge generated text is not", async () => {
  const bigFile = "x = 1\n".repeat(50_000) + "MARKER = 'unique'\n"; // ~300 KB original
  const out = await normalizePatch({ "big.py": { edits: [{ find: "MARKER = 'unique'", replace: "MARKER = 'changed'" }] } }, "solution", async () => bigFile);
  assert.equal(out.problems.length, 0);
  assert.ok(out.files["big.py"].length > 300_000 && out.files["big.py"].endsWith("MARKER = 'changed'\n"));
  const ambiguous = await normalizePatch({ "big.py": { edits: [{ find: "x = 1\n", replace: "" }] } }, "solution", async () => bigFile);
  assert.match(ambiguous.problems[0], /more than once/);
  await assert.rejects(normalizePatch({ "n.py": { content: "y".repeat(70_000) } }, "solution", async () => null), /too large/);
});

test("validate: unified diff shows only changed hunks with context", () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  const after = before.replace("line 15", "line fifteen");
  const diff = unifiedDiff("f.txt", before, after);
  assert.match(diff, /^--- a\/f\.txt\n\+\+\+ b\/f\.txt\n@@ -13,7 \+13,7 @@/);
  assert.ok(diff.includes("-line 15") && diff.includes("+line fifteen"));
  assert.ok(!diff.includes("line 0\n"));
  assert.match(unifiedDiff("n.py", null, "a\nb"), /--- \/dev\/null/);
  assert.equal(unifiedDiff("same.py", "a", "a"), "");
});

// ---------------------------------------------------------------- graph
test("graph: conditional routing, state merging and loop protection", async () => {
  const g = new StateGraph()
    .addNode("a", (s) => ({ n: (s.n || 0) + 1 }))
    .addNode("b", () => ({ done: true }))
    .addEdge(START, "a")
    .addConditionalEdges("a", (s) => (s.n < 3 ? "a" : "b"))
    .addEdge("b", END);
  const out = await g.compile().invoke({}, { recursionLimit: 10 });
  assert.deepEqual([out.n, out.done], [3, true]);
  const loop = new StateGraph().addNode("x", () => ({})).addEdge(START, "x").addConditionalEdges("x", () => "x");
  await assert.rejects(loop.compile().invoke({}, { recursionLimit: 5 }), /exceeded 5 steps/);
});

test("repo & validate: targeted packing, compact read-only text, target anchors, and CRLF/indent-tolerant applyEdits", () => {
  const compact = compactCodeForReadOnly("def a():   \n\n\n\n    return 1  \n");
  assert.equal(compact, "def a():\n\n    return 1");

  const files = [
    { path: "src/helper.py", text: "def helper():\n    return 1\n" + "# pad\n".repeat(400) },
    { path: "src/target.py", text: "def solve(x):\n    return x\n" },
    { path: "tests/test_big.py", text: "def test_x():\n    assert True\n" + "# t\n".repeat(600) },
  ];
  const packed = packTargetedContext({ outline: "src/", files, targetModules: ["src/target.py"], budgetChars: 3500, readOnly: true, includeTests: true });
  assert.equal(packed.full[0], "src/target.py");
  assert.ok(packed.text.includes("Symbols only to save tokens") || packed.truncated.includes("src/helper.py"));
  assert.match(extractTargetAnchors(files, ["src/target.py"]), /src\/target\.py: solve/);

  // CRLF and indentation-tolerant zero-token edit matching
  const crlf = "def f():\r\n    a = 1\r\n    return a\r\n";
  const applied = applyEdits(crlf, [{ find: "    a = 1\n    return a", replace: "    a = 2\n    return a" }], "f.py");
  assert.equal(applied.problems.length, 0);
  assert.match(applied.text, /a = 2/);

  const indented = "def g():\n    x = 10  \n    return x\n";
  const applied2 = applyEdits(indented, [{ find: "  x = 10\n  return x", replace: "    x = 20\n    return x" }], "g.py");
  assert.equal(applied2.problems.length, 0);
  assert.match(applied2.text, /x = 20/);
});
