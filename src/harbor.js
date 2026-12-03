// Harbor 0.25.x task package generator & zero-dependency binary ZIP packager.
// Targets Innodata AI Hackathon Track 1 (Coding Task Factory) with colinhacks/zod as baseline.

export const ZOD_BASELINE = {
  owner: "colinhacks",
  repo: "zod",
  label: "colinhacks/zod",
  url: "https://github.com/colinhacks/zod",
  language: "TypeScript",
  testRunner: "vitest",
  buildCommand: "pnpm install --frozen-lockfile && pnpm build",
  license: "MIT",
  sampleCommit: "v3/main",
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function slugify(text = "", fallback = "task") {
  const s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || fallback;
}

function escapeToml(s = "") {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ").trim();
}

export function isCommitHash(s = "") {
  return /^[0-9a-f]{40}$/i.test(String(s || "").trim());
}

/** Detect repository runtime, package/build commands, and test runner conventions. */
export function detectRepoProfile({ label = "", url = "", files = [], tests = {} } = {}) {
  const lower = `${label} ${url}`.toLowerCase();
  const paths = Array.isArray(files) ? files : Object.keys(files || {});
  const allPaths = [...paths, ...Object.keys(tests || {})];

  const isZod = /colinhacks\/zod/.test(lower)
    || allPaths.some((p) => /^packages\/zod\//.test(p))
    || allPaths.some((p) => /zodError|ZodType|ZodSchema/i.test(p));
  const hasPy = allPaths.some((p) => /\.py$/i.test(p));
  const hasCpp = allPaths.some((p) => /\.(cpp|cc|cxx|hpp|h)$/i.test(p)) || allPaths.some((p) => /(^|\/)CMakeLists\.txt$/i.test(p));
  const hasVitest = isZod || allPaths.some((p) => /vitest\.config/i.test(p))
    || Object.values(tests || {}).some((src) => /from\s+["']vitest["']/.test(String(src)));
  const hasTs = isZod || allPaths.some((p) => /\.(ts|tsx)$/i.test(p));

  if (isZod || hasVitest || hasTs) {
    return {
      kind: isZod ? "zod-vitest" : "ts-vitest",
      language: "TypeScript",
      runner: "vitest",
      repository: isZod ? "colinhacks/zod" : (label || "typescript-repo"),
      repositoryUrl: url || (isZod ? ZOD_BASELINE.url : ""),
      license: isZod ? "MIT" : "MIT",
    };
  }
  if (hasPy) {
    return { kind: "python-pytest", language: "Python", runner: "pytest", repository: label || "python-repo", repositoryUrl: url || "", license: "BSD-3-Clause" };
  }
  if (hasCpp) {
    return { kind: "cpp-ctest", language: "C++", runner: "ctest", repository: label || "cpp-repo", repositoryUrl: url || "", license: "MIT" };
  }
  return { kind: "node-test", language: "JavaScript", runner: "node --test", repository: label || "node-repo", repositoryUrl: url || "", license: "MIT" };
}

/** Render Harbor instruction.md — the ONLY file visible to the evaluated coding agent (leak-free). */
export function renderInstructionMd(spec, profile) {
  const criteriaLines = (spec.acceptance_criteria || [])
    .map((c) => `- **${c.cid}**: ${c.description}`)
    .join("\n");
  const modulesLines = (spec.target_modules || []).length
    ? (spec.target_modules || []).map((m) => `- \`${m}\``).join("\n")
    : "- Repository source modules as appropriate";

  return [
    `# ${spec.title}`,
    ``,
    `- **Category**: ${spec.category || "feature"}`,
    `- **Difficulty**: ${spec.difficulty || "medium"}`,
    `- **Repository**: ${profile.repository}`,
    `- **Language / Test Runner**: ${profile.language} / \`${profile.runner}\``,
    ``,
    `## Problem Description`,
    ``,
    spec.problem_statement,
    ``,
    `## Target Files / Modules`,
    ``,
    modulesLines,
    ``,
    `## Acceptance Criteria`,
    ``,
    criteriaLines,
    ``,
    `## Constraints`,
    ``,
    `- Implement clean, backwards-compatible feature behaviour matching all existing conventions in the repository.`,
    `- Do not break any existing repository tests or public exports.`,
    ``,
  ].join("\n");
}

/** Render Harbor 0.25.x task.toml metadata with repository details and 40-char base_commit. */
export function renderTaskToml({ spec, profile, baseCommit = "" }) {
  const commit = isCommitHash(baseCommit) ? baseCommit.toLowerCase() : "0".repeat(40);
  const category = spec.category === "bugfix_hardening" ? "feature" : (spec.category || "feature");
  return [
    `version = "1.0"`,
    ``,
    `[metadata]`,
    `author_name = "KODE_FACTORY"`,
    `task_id = "${escapeToml(spec.task_id || "TASK-1")}"`,
    `title = "${escapeToml(spec.title)}"`,
    `category = "${escapeToml(category)}"`,
    `difficulty = "${escapeToml(spec.difficulty || "medium")}"`,
    `repository = "${escapeToml(profile.repository)}"`,
    `repository_url = "${escapeToml(profile.repositoryUrl || ZOD_BASELINE.url)}"`,
    `base_commit = "${commit}"`,
    `base_commit_verified = ${isCommitHash(baseCommit) ? "true" : "false"}`,
    `language = "${escapeToml(profile.language)}"`,
    `test_runner = "${escapeToml(profile.runner)}"`,
    `license = "${escapeToml(profile.license || "MIT")}"`,
    `harbor_version = "0.25.x"`,
    ``,
    `[verifier]`,
    `timeout_sec = 600.0`,
    ``,
    `[agent]`,
    `timeout_sec = 600.0`,
    ``,
    `[environment]`,
    `build_timeout_sec = 900.0`,
    `cpus = 2`,
    `memory_mb = 4096`,
    `storage_mb = 10240`,
    ``,
  ].join("\n");
}

/** Render Harbor environment/Dockerfile built at the exact starting base_commit. */
export function renderDockerfile({ profile, baseCommit = "" }) {
  const repoUrl = profile.repositoryUrl || ZOD_BASELINE.url;
  const gitRef = isCommitHash(baseCommit) ? baseCommit.toLowerCase() : "main";

  if (profile.kind === "zod-vitest" || profile.kind === "ts-vitest") {
    return [
      `FROM node:22-bookworm-slim`,
      `RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash && rm -rf /var/lib/apt/lists/*`,
      `RUN corepack enable && corepack prepare pnpm@latest --activate`,
      `WORKDIR /app`,
      `RUN git clone "${repoUrl}.git" /app \\`,
      `    && git checkout "${gitRef}" \\`,
      `    && pnpm install --frozen-lockfile \\`,
      `    && pnpm build`,
      `CMD ["sleep", "infinity"]`,
      ``,
    ].join("\n");
  }

  if (profile.kind === "python-pytest") {
    return [
      `FROM python:3.12-slim`,
      `RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash && rm -rf /var/lib/apt/lists/*`,
      `WORKDIR /app`,
      `RUN git clone "${repoUrl}.git" /app \\`,
      `    && git checkout "${gitRef}" \\`,
      `    && pip install --no-cache-dir -e . pytest`,
      `CMD ["sleep", "infinity"]`,
      ``,
    ].join("\n");
  }

  if (profile.kind === "cpp-ctest") {
    return [
      `FROM ubuntu:24.04`,
      `RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash build-essential cmake && rm -rf /var/lib/apt/lists/*`,
      `WORKDIR /app`,
      `RUN git clone "${repoUrl}.git" /app \\`,
      `    && git checkout "${gitRef}" \\`,
      `    && cmake -B build -DCMAKE_BUILD_TYPE=Release \\`,
      `    && cmake --build build -j"$(nproc)"`,
      `CMD ["sleep", "infinity"]`,
      ``,
    ].join("\n");
  }

  return [
    `FROM node:22-bookworm-slim`,
    `RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash && rm -rf /var/lib/apt/lists/*`,
    `WORKDIR /app`,
    `RUN git clone "${repoUrl}.git" /app && git checkout "${gitRef}"`,
    `CMD ["sleep", "infinity"]`,
    ``,
  ].join("\n");
}

/** Render Harbor solution/solve.sh applying fix.patch cleanly and rebuilding if needed. */
export function renderSolveSh(profile) {
  const rebuild = profile.kind === "zod-vitest" || profile.kind === "ts-vitest"
    ? `\nif [ -f package.json ] && grep -q '"build"' package.json; then pnpm build; fi`
    : (profile.kind === "cpp-ctest" ? `\ncmake --build build -j"$(nproc)"` : "");
  return [
    `#!/usr/bin/env bash`,
    `set -euo pipefail`,
    `cd /app`,
    `SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"`,
    `git apply --whitespace=nowarn "\${SCRIPT_DIR}/fix.patch"${rebuild}`,
    ``,
  ].join("\n");
}

/**
 * Render Harbor 0.25.x tests/test.sh implementing the exact Grading Reward rule:
 * - If any existing pass_to_pass regression test fails -> reward 0.0
 * - Else if all fail_to_pass feature tests pass -> reward 1.0
 * - Otherwise -> share of passing fail_to_pass tests.
 */
export function renderTestSh({ profile, f2pPaths, p2pPaths }) {
  const f2pArgs = f2pPaths.map((p) => `"${p}"`).join(" ");
  const p2pCheck = profile.kind === "zod-vitest" || profile.kind === "ts-vitest"
    ? `if ! pnpm exec vitest run "$p2p"; then P2P_FAILED=1; break; fi`
    : profile.kind === "python-pytest"
      ? `if ! pytest -q "$p2p"; then P2P_FAILED=1; break; fi`
      : profile.kind === "cpp-ctest"
        ? `if ! ctest --test-dir build --output-on-failure; then P2P_FAILED=1; break; fi`
        : `if ! node --test "$p2p"; then P2P_FAILED=1; break; fi`;

  const f2pCheck = profile.kind === "zod-vitest" || profile.kind === "ts-vitest"
    ? `if pnpm exec vitest run "$f2p"; then F2P_PASSED=$((F2P_PASSED + 1)); fi`
    : profile.kind === "python-pytest"
      ? `if pytest -q "$f2p"; then F2P_PASSED=$((F2P_PASSED + 1)); fi`
      : profile.kind === "cpp-ctest"
        ? `if ctest --test-dir build --output-on-failure -R "$(basename "$f2p")"; then F2P_PASSED=$((F2P_PASSED + 1)); fi`
        : `if node --test "$f2p"; then F2P_PASSED=$((F2P_PASSED + 1)); fi`;

  const p2pBlock = p2pPaths.length
    ? p2pPaths.map((p) => `"${p}"`).join(" ")
    : "";

  return [
    `#!/usr/bin/env bash`,
    `set -u`,
    `mkdir -p /logs/verifier`,
    `cd /app`,
    `SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"`,
    ``,
    `# Copy generated feature tests into /app preserving exact repo-relative paths`,
    `if [ -d "\${SCRIPT_DIR}/files" ]; then`,
    `  cp -r "\${SCRIPT_DIR}/files/." /app/`,
    `fi`,
    ``,
    `P2P_FAILED=0`,
    `for p2p in ${p2pBlock}; do`,
    `  [ -n "$p2p" ] || continue`,
    `  ${p2pCheck}`,
    `done`,
    ``,
    `if [ "$P2P_FAILED" -ne 0 ]; then`,
    `  echo "0.0" > /logs/verifier/reward.txt`,
    `  exit 0`,
    `fi`,
    ``,
    `F2P_TOTAL=0`,
    `F2P_PASSED=0`,
    `for f2p in ${f2pArgs}; do`,
    `  [ -n "$f2p" ] || continue`,
    `  F2P_TOTAL=$((F2P_TOTAL + 1))`,
    `  ${f2pCheck}`,
    `done`,
    ``,
    `if [ "$F2P_TOTAL" -eq 0 ]; then`,
    `  echo "0.0" > /logs/verifier/reward.txt`,
    `elif [ "$F2P_PASSED" -eq "$F2P_TOTAL" ]; then`,
    `  echo "1.0" > /logs/verifier/reward.txt`,
    `else`,
    `  awk -v p="$F2P_PASSED" -v t="$F2P_TOTAL" 'BEGIN { printf "%.4f\\n", p / t }' > /logs/verifier/reward.txt`,
    `fi`,
    ``,
  ].join("\n");
}

/**
 * Assemble a complete Harbor 0.25.x task package directory map for a generated bundle:
 * instruction.md, task.toml, environment/Dockerfile, solution/solve.sh + fix.patch, tests/...
 */
export function buildHarborTaskPackage({ bundle, repoUrl = "", baseCommit = "", existingTests = [], license = "" } = {}) {
  const spec = bundle?.task_spec || {};
  const auditRepo = bundle?.audit?.repository || {};
  const label = auditRepo.label || "";
  const effectiveCommit = isCommitHash(baseCommit)
    ? baseCommit.toLowerCase()
    : (isCommitHash(auditRepo.base_commit) ? auditRepo.base_commit.toLowerCase() : "");
  const effectiveUrl = repoUrl || auditRepo.repo_url || (/^[\w.-]+\/[\w.-]+/.test(label) ? `https://github.com/${label.split("@")[0]}` : "");

  const profile = detectRepoProfile({
    label,
    url: effectiveUrl,
    files: auditRepo.selected || Object.keys(bundle?.reference_solution || {}),
    tests: bundle?.tests || {},
  });
  if (license) profile.license = license;

  const taskSlug = `${slugify(spec.task_id || "task", "task")}-${slugify(spec.title, "feature")}`;
  const f2pEntries = Object.keys(bundle?.tests || {});
  const p2pSource = existingTests?.length ? existingTests : (auditRepo.existing_test_paths || []);
  const p2pList = [...new Set(p2pSource.filter((p) => p && !f2pEntries.includes(p)))].slice(0, 64);

  const files = {
    "instruction.md": renderInstructionMd(spec, profile),
    "task.toml": renderTaskToml({ spec, profile, baseCommit: effectiveCommit }),
    "environment/Dockerfile": renderDockerfile({ profile, baseCommit: effectiveCommit }),
    "solution/fix.patch": bundle?.reference_patch || "",
    "solution/solve.sh": renderSolveSh(profile),
    "tests/test.sh": renderTestSh({ profile, f2pPaths: f2pEntries, p2pPaths: p2pList }),
    "tests/fail_to_pass.json": JSON.stringify(f2pEntries, null, 2) + "\n",
    "tests/pass_to_pass.json": JSON.stringify(p2pList, null, 2) + "\n",
  };

  for (const [origPath, content] of Object.entries(bundle?.tests || {})) {
    const cleanRel = String(origPath).replace(/^\/+/, "");
    files[`tests/files/${cleanRel}`] = content;
  }

  return {
    harbor_version: "0.25.x",
    task_slug: taskSlug,
    repository: profile.repository,
    repository_url: profile.repositoryUrl || ZOD_BASELINE.url,
    base_commit: effectiveCommit || null,
    test_runner: profile.runner,
    fail_to_pass_count: f2pEntries.length,
    pass_to_pass_count: p2pList.length,
    files,
  };
}

/**
 * Create an uncompressed (STORE) standard ZIP archive from `{ path: string | Uint8Array }`
 * without external dependencies. Readable by `readZipIndex`, OS unzip, Python zipfile, and Docker builds.
 */
export function buildHarborZip(fileMap) {
  const enc = new TextEncoder();
  const entries = Object.entries(fileMap || {}).map(([name, content]) => ({
    nameBytes: enc.encode(String(name).replace(/^\/+/, "")),
    data: content instanceof Uint8Array ? content : enc.encode(String(content ?? "")),
    isExec: /\.(sh|cmd)$/i.test(name),
  }));

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const crc = crc32(e.data);
    const lfh = new Uint8Array(30 + e.nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true);      // method 0 (STORE)
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, e.data.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, e.nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(e.nameBytes, 30);

    const cdfh = new Uint8Array(46 + e.nameBytes.length);
    const cv = new DataView(cdfh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 0x0314, true); // UNIX permissions attribute compatibility
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, e.nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, e.isExec ? (0o100755 << 16) >>> 0 : (0o100644 << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    cdfh.set(e.nameBytes, 46);

    localParts.push(lfh, e.data);
    cdParts.push(cdfh);
    offset += lfh.length + e.data.length;
  }

  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + cdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) { out.set(part, pos); pos += part.length; }
  for (const part of cdParts) { out.set(part, pos); pos += part.length; }
  out.set(eocd, pos);
  return out;
}
