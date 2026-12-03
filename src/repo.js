// Everything needed to work with repositories far bigger than a model's context window:
// filter the file list, rank files against the feature request, summarise the layout, and pack only
// the most relevant code into a character budget.

export const CHARS_PER_TOKEN = 3.2; // conservative for source code

const IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", "bower_components", "vendor", "third_party", "dist", "build", "out",
  "target", "coverage", ".next", ".nuxt", ".cache", ".idea", ".vscode", "__pycache__", ".venv", "venv", "env",
  ".tox", ".mypy_cache", ".pytest_cache", ".gradle", "Pods", "DerivedData", ".terraform", "site-packages",
  "migrations_old", "__snapshots__",
]);
const SOURCE_EXT = new Set([
  "py", "js", "jsx", "mjs", "cjs", "ts", "tsx", "java", "kt", "go", "rs", "rb", "php", "cs", "c", "cc", "cpp", "h",
  "hpp", "scala", "swift", "sql", "sh", "vue", "svelte", "json", "toml", "yaml", "yml", "md", "txt",
]);
const MANIFESTS = new Set([
  "README.md", "readme.md", "README", "package.json", "pyproject.toml", "requirements.txt", "setup.py", "setup.cfg",
  "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "Gemfile", "composer.json", "Makefile", "tsconfig.json",
]);
const SKIP_NAME = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|composer\.lock|go\.sum)$|\.min\.(js|css)$|\.map$|\.lock$/;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs)(\/|$)|(\.|_)(test|spec)\.[a-z]+$|(^|\/)test_[^/]+$/i;
const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "when", "should", "must", "can", "add",
  "new", "feature", "make", "use", "using", "have", "has", "are", "was", "will", "able", "allow", "support", "via", "per"]);

export const isTestPath = (path) => TEST_PATH.test(path);

/** Keep source-like files; drop vendored/build/binary/huge files. Returns the kept list and counts. */
export function filterTree(entries, { maxFileBytes = 200_000 } = {}) {
  const kept = [];
  const stats = { total: entries.length, kept: 0, ignoredDir: 0, ignoredType: 0, tooLarge: 0 };
  for (const e of entries) {
    const path = e.path;
    const segments = path.split("/");
    if (segments.slice(0, -1).some((s) => IGNORED_DIRS.has(s))) { stats.ignoredDir++; continue; }
    const name = segments[segments.length - 1];
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    if (SKIP_NAME.test(path) || !(SOURCE_EXT.has(ext) || MANIFESTS.has(name))) { stats.ignoredType++; continue; }
    if (e.size > maxFileBytes) { stats.tooLarge++; continue; }
    kept.push({ path, size: e.size });
  }
  stats.kept = kept.length;
  return { files: kept, stats };
}

/** lower-case word pieces from prose or identifiers (splits camelCase and snake_case). */
export function tokenize(text) {
  const out = new Set();
  const words = String(text).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z][a-z0-9]{2,}/g) || [];
  for (let w of words) {
    if (STOP.has(w)) continue;
    out.add(w);
    if (w.length > 4 && w.endsWith("s")) out.add(w.slice(0, -1)); // crude plural folding
  }
  return [...out];
}

/** Rank paths against the request using only the path text: cheap enough for 20k+ files. */
export function scorePaths(files, tokens) {
  const scored = new Array(files.length);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const lower = f.path.toLowerCase();
    const slash = lower.lastIndexOf("/");
    const name = lower.slice(slash + 1);
    let score = 0;
    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];
      if (name.includes(tok)) score += 3;
      else if (lower.includes(tok)) score += 1.2;
    }
    if (score > 0) {
      if (isTestPath(f.path)) score *= 0.6; // tests are useful as style examples, not as targets
      else if (/(^|\/)(src|lib|app|core|pkg|internal)\//.test(lower)) score += 0.4;
      score -= Math.min(f.size / 400_000, 0.5); // slightly prefer smaller, focused files
    }
    scored[i] = { ...f, score };
  }
  return scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
}

/** Boost by what is inside the file (identifiers matching the request). Used when reading is free (ZIP). */
export function scoreContent(text, tokens) {
  const lower = text.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    let idx = lower.indexOf(tok);
    let count = 0;
    while (idx !== -1 && count < 8) { count++; idx = lower.indexOf(tok, idx + tok.length); }
    score += count;
  }
  return score;
}

const SIGNATURE_PATTERNS = [
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm,
  /^\s*class\s+([A-Za-z_]\w*)/gm,
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
  /^\s*(?:export\s+)?(?:abstract\s+)?(?:class|interface|enum|type)\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/gm,
  /^\s*(?:pub\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)/gm,
  /^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:final\s+)?[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;{]*\)\s*(?:throws [\w, .]+)?\s*\{/gm,
];

export function extractSignatures(text, limit = 40) {
  const names = new Set();
  for (const re of SIGNATURE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) && names.size < limit) names.add(m[1]);
  }
  return [...names].slice(0, limit);
}

/** A compact directory summary that stays small for any repo size. */
export function buildOutline(files, maxLines = 60) {
  const counts = new Map();
  for (const f of files) {
    const parts = f.path.split("/");
    const key = parts.length === 1 ? "(root)" : parts.slice(0, Math.min(2, parts.length - 1)).join("/") + "/";
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const lines = rows.slice(0, maxLines).map(([dir, n]) => `${dir}  (${n} file${n === 1 ? "" : "s"})`);
  if (rows.length > maxLines) lines.push(`... and ${rows.length - maxLines} more directories`);
  return lines.join("\n");
}

/**
 * Pack files into a character budget, most relevant first. Whole files while they fit, then truncated
 * heads with a signature list, then path-only mentions. Returns the text and what was included.
 */
export function packContext({ outline, files, budgetChars }) {
  const header = `Repository layout:\n${outline}\n\n`;
  let remaining = Math.max(0, budgetChars - header.length);
  const parts = [header];
  const report = { full: [], truncated: [], omitted: [] };
  for (const f of files) {
    const frame = `<<<FILE ${f.path}>>>\n`;
    const end = `\n<<<END FILE>>>\n`;
    const overhead = frame.length + end.length;
    if (f.text.length + overhead <= remaining) {
      parts.push(frame + f.text + end);
      remaining -= f.text.length + overhead;
      report.full.push(f.path);
    } else if (remaining > 1500 + overhead) {
      const keep = Math.floor((remaining - overhead - 200) * 0.85);
      const sigs = extractSignatures(f.text, 25);
      const note = `\n[... truncated: ${f.text.length - keep} more characters. Other symbols: ${sigs.join(", ")}]`;
      parts.push(frame + f.text.slice(0, keep) + note + end);
      remaining -= keep + note.length + overhead;
      report.truncated.push(f.path);
    } else {
      report.omitted.push(f.path);
    }
  }
  if (report.omitted.length) parts.push(`Other relevant files not shown (budget): ${report.omitted.join(", ")}\n`);
  const text = parts.join("");
  return { text, chars: text.length, ...report };
}

export const approxTokens = (chars) => Math.ceil(chars / CHARS_PER_TOKEN);

/** Trim trailing spaces and collapse repeated blank lines for read-only prompts (never used on edit targets). */
export function compactCodeForReadOnly(text) {
  return String(text || "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/**
 * Role-optimized context packer: puts `targetModules` first in full, compacts non-target support files to
 * signatures once budget tightens, and caps style-reference tests so token spend stays minimal.
 */
export function packTargetedContext({ outline, files, targetModules = [], budgetChars, readOnly = false, includeTests = true }) {
  const targets = new Set(targetModules || []);
  const targetFiles = [];
  const supportFiles = [];
  const testFiles = [];
  for (const f of files) {
    if (targets.has(f.path)) targetFiles.push(f);
    else if (isTestPath(f.path)) testFiles.push(f);
    else supportFiles.push(f);
  }
  const ordered = [
    ...targetFiles.map((f) => ({ path: f.path, text: readOnly ? compactCodeForReadOnly(f.text) : f.text, priority: "target" })),
    ...supportFiles.map((f) => ({ path: f.path, text: readOnly ? compactCodeForReadOnly(f.text) : f.text, priority: "support" })),
  ];
  if (includeTests && testFiles.length) {
    const sample = testFiles[0];
    const maxSample = 3500;
    const text = sample.text.length > maxSample
      ? sample.text.slice(0, maxSample) + "\n[... style sample truncated ...]"
      : sample.text;
    ordered.push({ path: sample.path, text, priority: "test" });
  }

  const header = `Repository layout:\n${outline}\n\n`;
  let remaining = Math.max(0, budgetChars - header.length);
  const parts = [header];
  const report = { full: [], truncated: [], omitted: [] };

  for (const f of ordered) {
    const frame = `<<<FILE ${f.path}>>>\n`;
    const end = `\n<<<END FILE>>>\n`;
    const overhead = frame.length + end.length;
    if (f.text.length + overhead <= remaining && (f.priority === "target" || remaining > budgetChars * 0.25 || f.text.length < 3000)) {
      parts.push(frame + f.text + end);
      remaining -= f.text.length + overhead;
      report.full.push(f.path);
    } else if (f.priority !== "target" && remaining > 300 + overhead) {
      const sigs = extractSignatures(f.text, 25);
      const sigBlock = sigs.length ? `[Symbols only to save tokens: ${sigs.join(", ")}]` : f.text.slice(0, Math.min(400, remaining - overhead));
      if (sigBlock.length + overhead <= remaining) {
        parts.push(frame + sigBlock + end);
        remaining -= sigBlock.length + overhead;
        report.truncated.push(f.path);
      } else {
        report.omitted.push(f.path);
      }
    } else if (remaining > 1200 + overhead) {
      const keep = Math.floor((remaining - overhead - 200) * 0.85);
      const sigs = extractSignatures(f.text, 25);
      const note = `\n[... truncated: ${f.text.length - keep} more characters. Other symbols: ${sigs.join(", ")}]`;
      parts.push(frame + f.text.slice(0, keep) + note + end);
      remaining -= keep + note.length + overhead;
      report.truncated.push(f.path);
    } else {
      report.omitted.push(f.path);
    }
  }
  if (report.omitted.length) parts.push(`Other files (omitted for token budget): ${report.omitted.join(", ")}\n`);
  const text = parts.join("");
  return { text, chars: text.length, ...report };
}

/** Deterministic zero-token anchor extractor for CoderAgent to improve first-try `find` accuracy. */
export function extractTargetAnchors(files, targetModules = []) {
  const targets = new Set(targetModules || []);
  const out = [];
  for (const f of files) {
    if (targets.size && !targets.has(f.path)) continue;
    const sigs = extractSignatures(f.text, 15);
    if (sigs.length) out.push(`${f.path}: ${sigs.join(", ")}`);
  }
  return out.join("\n");
}
