// Checks applied to everything a model returns before it is shown as a result.

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.kind = "invalid_output";
  }
}

// Tolerates how small models actually write ids: AC-1, AC1, ac_1, AC 1, AC-01.
const CID_STANDALONE = /(?<![A-Za-z0-9])AC[-_ ]?0*(\d+)(?!\d)/gi; // AC-1, ac_2, test_ac1_x
const CID_CAMEL = /(?<=[a-z])AC[-_ ]?0*(\d+)(?!\d)/g;          // TestAC2 (but not "tracing1" or "MAC-2")
const MAX_FILES = 12;
const MAX_FILE_CHARS = 60_000;
const MAX_TOTAL_CHARS = 200_000;

/** A repository-relative path that cannot escape the repo or touch git internals. */
export function safeRepoPath(path) {
  if (typeof path !== "string" || !path || path.length > 200) return null;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0") || /^[A-Za-z]:/.test(path)) return null;
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === ".." || p === ".")) return null;
  if (parts[0] === ".git") return null;
  return parts.join("/");
}

const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function validateSpec(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("The task specification must be a JSON object.");
  const title = text(raw.title, 200);
  const problem = text(raw.problem_statement, 4000);
  if (!title || !problem) throw new ValidationError("The task specification needs a title and a problem_statement.");
  const list = Array.isArray(raw.acceptance_criteria) ? raw.acceptance_criteria : [];
  const seen = new Set();
  const criteria = [];
  for (const item of list) {
    const description = text(typeof item === "string" ? item : item?.description, 500);
    if (!description) continue;
    let cid = text(item?.cid, 20).toUpperCase();
    if (!/^AC-\d+$/.test(cid) || seen.has(cid)) cid = `AC-${criteria.length + 1}`;
    while (seen.has(cid)) cid = `AC-${Number(cid.slice(3)) + 1}`;
    seen.add(cid);
    criteria.push({ cid, description });
  }
  if (!criteria.length) throw new ValidationError("The task specification needs at least one acceptance criterion.");
  const modules = Array.isArray(raw.target_modules) ? raw.target_modules : String(raw.target_modules || "").split(/[,\n]/);
  return {
    task_id: text(raw.task_id, 60) || "TASK-1",
    title,
    category: text(raw.category, 60) || "application",
    problem_statement: problem,
    target_modules: modules.map((m) => text(m, 200)).filter(Boolean).slice(0, 20),
    acceptance_criteria: criteria.slice(0, 12),
  };
}

/** Apply search/replace edits to an original file (with zero-token CRLF/whitespace tolerance). Returns {text, problems}. */
export function applyEdits(original, edits, path = "file") {
  let out = original;
  const problems = [];
  for (const [i, edit] of (Array.isArray(edits) ? edits : []).entries()) {
    const find = typeof edit?.find === "string" ? edit.find : "";
    const replace = typeof edit?.replace === "string" ? edit.replace : "";
    if (!find) { problems.push(`${path}: edit ${i + 1} has an empty "find" text.`); continue; }
    const first = out.indexOf(find);
    if (first !== -1) {
      if (out.indexOf(find, first + find.length) !== -1) { problems.push(`${path}: edit ${i + 1} "find" text matches more than once; include more surrounding lines.`); continue; }
      out = out.slice(0, first) + replace + out.slice(first + find.length);
      continue;
    }
    // Zero-token fallback 1: CRLF <-> LF normalization
    const normFind = find.replace(/\r\n/g, "\n");
    if (out.includes("\r\n") && !find.includes("\r\n")) {
      const crlfFind = normFind.replace(/\n/g, "\r\n");
      const crlfIdx = out.indexOf(crlfFind);
      if (crlfIdx !== -1 && out.indexOf(crlfFind, crlfIdx + crlfFind.length) === -1) {
        out = out.slice(0, crlfIdx) + replace.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") + out.slice(crlfIdx + crlfFind.length);
        continue;
      }
    }
    // Zero-token fallback 2: unique line-trimmed block match (fixes minor trailing-space / indent drift)
    const origLines = out.split("\n");
    const findLines = normFind.replace(/\n$/, "").split("\n").map((l) => l.trim());
    if (findLines.length >= 2 && findLines.some(Boolean)) {
      const matches = [];
      for (let r = 0; r <= origLines.length - findLines.length; r++) {
        let ok = true;
        for (let k = 0; k < findLines.length; k++) {
          if (origLines[r + k].trim() !== findLines[k]) { ok = false; break; }
        }
        if (ok) matches.push(r);
      }
      if (matches.length === 1) {
        const at = matches[0];
        const repLines = replace.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
        origLines.splice(at, findLines.length, ...repLines);
        out = origLines.join("\n");
        continue;
      }
      if (matches.length > 1) {
        problems.push(`${path}: edit ${i + 1} "find" text matches more than once; include more surrounding lines.`);
        continue;
      }
    }
    problems.push(`${path}: edit ${i + 1} "find" text was not found in the original file.`);
  }
  return { text: out, problems };
}

/**
 * Normalise a model's `files` object. Each value is a string (whole file), {content}, or {edits:[{find,replace}]}.
 * `getOriginal(path)` returns the original text (or null for a new file). Returns {files, created, modified, problems}.
 */
export async function normalizePatch(value, label, getOriginal) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
    throw new ValidationError(`The generated ${label} must contain at least one file.`);
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_FILES) throw new ValidationError(`The generated ${label} has too many files (${entries.length}; the limit is ${MAX_FILES}).`);
  const files = {}, created = [], modified = [], problems = [];
  let total = 0;
  for (const [rawPath, spec] of entries) {
    const path = safeRepoPath(rawPath);
    if (!path) throw new ValidationError(`Unsafe file path in generated ${label}: ${String(rawPath).slice(0, 80)}`);
    const original = await getOriginal(path); // null/undefined when the file does not exist yet
    const existed = original !== null && original !== undefined;
    let content;
    let generated; // characters the model actually wrote (an edit to a big file is cheap)
    if (typeof spec === "string") content = spec;
    else if (spec && typeof spec.content === "string") content = spec.content;
    else if (spec && Array.isArray(spec.edits)) {
      if (!existed) {
        problems.push(`${path}: edits were given but the file does not exist; send the whole file as "content".`);
        continue;
      }
      const applied = applyEdits(original, spec.edits, path);
      problems.push(...applied.problems);
      content = applied.text;
      generated = spec.edits.reduce((n, e) => n + String(e?.find ?? "").length + String(e?.replace ?? "").length, 0);
    } else throw new ValidationError(`Generated ${label} file ${path} must be text, {content} or {edits}.`);
    if (!content.trim()) throw new ValidationError(`Generated ${label} file ${path} is empty.`);
    generated = generated ?? content.length;
    if (generated > MAX_FILE_CHARS) throw new ValidationError(`Generated ${label} file ${path} is too large (${generated} characters).`);
    total += generated;
    files[path] = content;
    (existed ? modified : created).push(path);
  }
  if (total > MAX_TOTAL_CHARS) throw new ValidationError(`The generated ${label} is too large overall.`);
  return { files, created, modified, problems };
}

export function criteriaCoverage(spec, tests) {
  const wanted = spec.acceptance_criteria.map((c) => c.cid);
  const found = new Set();
  for (const content of Object.values(tests)) for (const re of [CID_STANDALONE, CID_CAMEL]) for (const m of content.matchAll(re)) found.add(`AC-${Number(m[1])}`);
  return {
    covered: wanted.filter((c) => found.has(c)),
    missing: wanted.filter((c) => !found.has(c)),
  };
}

/** Python tokenizer-lite: catches truncated or unbalanced output without needing a Python runtime. */
function pythonDiagnostics(path, src) {
  const stack = [];
  const pairs = { ")": "(", "]": "[", "}": "{" };
  let line = 1;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\n") { line++; continue; }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; i--; continue; }
    if (c === '"' || c === "'") {
      const triple = src.startsWith(c.repeat(3), i);
      const quote = triple ? c.repeat(3) : c;
      const startLine = line;
      i += quote.length;
      let closed = false;
      for (; i < src.length; i++) {
        if (src[i] === "\\") { i++; continue; }
        if (src[i] === "\n") { line++; if (!triple) break; }
        if (src.startsWith(quote, i)) { i += quote.length - 1; closed = true; break; }
      }
      if (!closed) return `${path}: unterminated string starting on line ${startLine} (output may be cut off).`;
      continue;
    }
    if ("([{".includes(c)) stack.push([c, line]);
    else if (")]}".includes(c)) {
      const top = stack.pop();
      if (!top || top[0] !== pairs[c]) return `${path}: unbalanced "${c}" on line ${line}.`;
    }
  }
  if (stack.length) return `${path}: "${stack[stack.length - 1][0]}" opened on line ${stack[stack.length - 1][1]} is never closed (output may be cut off).`;
  return null;
}

export function syntaxDiagnostics(files) {
  const out = [];
  for (const [path, content] of Object.entries(files)) {
    if (path.endsWith(".json")) {
      try { JSON.parse(content); } catch (err) { out.push(`${path}: invalid JSON (${err.message}).`); }
    } else if (path.endsWith(".py")) {
      const d = pythonDiagnostics(path, content);
      if (d) out.push(d);
    }
  }
  return out;
}

const ASSERTION_RE = /\b(assert|assertEqual|assertRaises|assertIn|assertTrue|assertFalse|assertAlmostEqual|expect|should|pytest\.raises|assert_eq!|assert_ne!|t\.Error|t\.Fatal|t\.Fail)\b|\bassert\.(equal|deepEqual|strictEqual|ok|throws|rejects|match)\b/;
const TRIVIAL_PY_RE = /^\s*assert\s+(True|1|not\s+False)\s*(?:#.*)?$/m;
const TRIVIAL_JS_RE = /assert\.(ok|equal)\(\s*(true|1)\s*(?:,\s*[^)]*)?\)/;

/** Detect empty/stub test files and flag trivial assertions as quality warnings. */
export function assertionDiagnostics(tests) {
  const missing = [];
  const trivial = [];
  for (const [path, content] of Object.entries(tests || {})) {
    const src = String(content || "");
    if (!ASSERTION_RE.test(src)) {
      missing.push(`${path}: test file contains no assertions.`);
      continue;
    }
    if (TRIVIAL_PY_RE.test(src) || TRIVIAL_JS_RE.test(src)) {
      trivial.push(`${path}: contains a trivial always-true assertion (e.g. assert True).`);
    }
  }
  return { missing, trivial };
}

/** Check that local/relative imports in generated tests exist in the repo or generated solution. */
export function importGroundingDiagnostics(tests, repoPaths = [], solutionFiles = {}) {
  const known = new Set([...repoPaths, ...Object.keys(solutionFiles || {})]);
  const topDirs = new Set([...known].map((p) => p.split("/")[0]).filter(Boolean));
  const warnings = [];
  for (const [path, content] of Object.entries(tests || {})) {
    const src = String(content || "");
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    for (const m of src.matchAll(/(?:from|require\()\s*['"](\.\.?\/[^'"]+)['"]/g)) {
      const raw = m[1];
      const base = (dir ? `${dir}/${raw}` : raw).split("/");
      const norm = [];
      for (const seg of base) {
        if (seg === "." || !seg) continue;
        if (seg === "..") norm.pop();
        else norm.push(seg);
      }
      const rel = norm.join("/");
      const exists = known.has(rel) || known.has(`${rel}.js`) || known.has(`${rel}.mjs`) || known.has(`${rel}.ts`) || known.has(`${rel}.tsx`) || known.has(`${rel}.jsx`) || known.has(`${rel}/index.js`) || known.has(`${rel}/index.ts`) || known.has(`${rel}/index.tsx`);
      if (!exists) warnings.push(`${path}: relative import "${raw}" was not found in repository or solution.`);
    }
    if (path.endsWith(".py")) {
      for (const m of src.matchAll(/^\s*from\s+([a-zA-Z_][\w]*)\s+import\b/gm)) {
        const pkg = m[1];
        if (topDirs.has(pkg)) {
          const hasMod = [...known].some((p) => p.startsWith(`${pkg}/`) || p === `${pkg}.py`);
          if (!hasMod) warnings.push(`${path}: Python package "${pkg}" not found in repository or solution.`);
        }
      }
    }
  }
  return warnings;
}

/** Compute an objective 0..100 task quality score combining static checks and real execution evidence. */
export function computeQualityScore({ coverage, diagnostics = [], assertionInfo = { missing: [], trivial: [] }, groundingWarnings = [], solutionProblems = [], verification = null }) {
  const totalAc = (coverage?.covered?.length || 0) + (coverage?.missing?.length || 0);
  const covPts = totalAc ? Math.round((25 * (coverage?.covered?.length || 0)) / totalAc) : 0;
  const cleanPts = diagnostics.length === 0 && solutionProblems.length === 0 ? 20 : 0;
  let testPts = 15;
  if (assertionInfo.missing?.length) testPts -= 10;
  if (assertionInfo.trivial?.length) testPts -= 5;
  if (groundingWarnings.length) testPts -= 5;
  testPts = Math.max(0, testPts);

  let execPts = 0;
  if (verification?.executed) {
    if (verification.f2p_failed_before_patch) execPts += 15;
    if (verification.f2p_passed_after_patch) execPts += 15;
    if (verification.p2p_passed_after_patch) execPts += 10;
  }
  return {
    score: Math.min(100, covPts + cleanPts + testPts + execPts),
    breakdown: { criteria_coverage: covPts, clean_patch_and_syntax: cleanPts, assertion_and_import_quality: testPts, execution_verification: execPts },
  };
}

/** Unified diff. Trims unchanged head/tail first so a small edit to a huge file stays cheap, then LCS on the middle. */
export function unifiedDiff(path, before, after, context = 3) {
  const a = before === null ? [] : before.split("\n");
  const b = after.split("\n");
  const header = `--- ${before === null ? "/dev/null" : "a/" + path}\n+++ b/${path}\n`;
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail), midB = b.slice(head, b.length - tail);
  const n = midA.length, m = midB.length;
  const ops = [];
  for (let i = 0; i < head; i++) ops.push([" ", a[i]]);
  if (n * m > 4_000_000) {
    for (const l of midA) ops.push(["-", l]);
    for (const l of midB) ops.push(["+", l]);
  } else {
    const lcs = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = midA[i] === midB[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { ops.push([" ", midA[i]]); i++; j++; }
      else if (lcs[i + 1][j] >= lcs[i][j + 1]) ops.push(["-", midA[i++]]);
      else ops.push(["+", midB[j++]]);
    }
    while (i < n) ops.push(["-", midA[i++]]);
    while (j < m) ops.push(["+", midB[j++]]);
  }
  for (let i = a.length - tail; i < a.length; i++) ops.push([" ", a[i]]);
  if (!ops.some(([t]) => t !== " ")) return "";
  const keep = new Array(ops.length).fill(false);
  ops.forEach(([t], idx) => {
    if (t !== " ") for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++) keep[k] = true;
  });
  let out = header;
  let idx = 0, oldLine = 1, newLine = 1;
  while (idx < ops.length) {
    if (!keep[idx]) { const [t] = ops[idx]; if (t !== "+") oldLine++; if (t !== "-") newLine++; idx++; continue; }
    const startOld = oldLine, startNew = newLine;
    const hunk = [];
    let oldCount = 0, newCount = 0;
    while (idx < ops.length && keep[idx]) {
      const [t, line] = ops[idx];
      hunk.push(t + line);
      if (t !== "+") { oldCount++; oldLine++; }
      if (t !== "-") { newCount++; newLine++; }
      idx++;
    }
    out += `@@ -${startOld},${oldCount} +${startNew},${newCount} @@\n${hunk.join("\n")}\n`;
  }
  return out;
}
