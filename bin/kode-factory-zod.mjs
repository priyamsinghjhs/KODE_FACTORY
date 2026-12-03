#!/usr/bin/env node
// KODE_FACTORY Track 1 CLI: Automated Harbor 0.25.x Coding Task Factory on colinhacks/zod (or any clean local git clone).
// Enforces: unmodified starting commit, 40-char base_commit capture, 5 feature-only tasks,
// Harbor task directories (instruction.md, task.toml, environment/, solution/, tests/), and F2P/P2P + mutation checks.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runBatchFactory } from "../src/factory.js";
import { ZOD_BASELINE, buildHarborTaskPackage, isCommitHash } from "../src/harbor.js";
import { createResilientClient } from "../src/llm.js";
import { isTestPath } from "../src/repo.js";
import { runMutationTest, verifyTaskInSandbox } from "../src/sandbox.js";

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    repo: process.cwd(),
    out: "",
    count: 5,
    focus: "",
    provider: process.env.KODE_PROVIDER || "workers-ai",
    model: process.env.KODE_MODEL || "",
    allowDirty: false,
    verifySandbox: true,
    mutate: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (a === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Math.min(8, Number(argv[++i]) || 5));
    else if (a === "--focus" && argv[i + 1]) opts.focus = argv[++i];
    else if (a === "--provider" && argv[i + 1]) opts.provider = argv[++i];
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--allow-dirty") opts.allowDirty = true;
    else if (a === "--no-verify") opts.verifySandbox = false;
    else if (a === "--no-mutate") opts.mutate = false;
  }
  if (!opts.out) opts.out = path.resolve(opts.repo, "..", "harbor-zod-tasks");
  return opts;
}

function git(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

export function openGitRepoSource(repoDir, { allowDirty = false, ignoreDir = "" } = {}) {
  const rawLines = git(repoDir, ["status", "--porcelain"]).split(/\r?\n/).filter(Boolean);
  let ignoreRel = "";
  if (ignoreDir) {
    const rel = path.relative(path.resolve(repoDir), path.resolve(ignoreDir)).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && rel !== ".") ignoreRel = `${rel.replace(/\/+$/, "")}/`;
  }
  const dirtyLines = rawLines.filter((line) => {
    const filePart = line.slice(3).replace(/^"|"$/g, "").replace(/\\/g, "/");
    if (ignoreRel && (filePart.startsWith(ignoreRel) || filePart === ignoreRel.slice(0, -1))) return false;
    if (filePart === "node_modules/" || filePart.startsWith("node_modules/")) return false;
    return true;
  });
  if (dirtyLines.length && !allowDirty) {
    throw new Error(`Refusing modified repository at ${repoDir}. Tasks must start from a clean unmodified commit.`);
  }
  const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);
  if (!isCommitHash(baseCommit)) {
    throw new Error(`Could not resolve 40-char commit hash at ${repoDir} (got "${baseCommit}").`);
  }
  let remoteUrl = "";
  try { remoteUrl = git(repoDir, ["remote", "get-url", "origin"]).replace(/\.git$/, ""); } catch { remoteUrl = ZOD_BASELINE.url; }
  const tracked = git(repoDir, ["ls-files"]).split(/\r?\n/).filter(Boolean);
  const files = tracked.map((relPath) => {
    const full = path.join(repoDir, ...relPath.split("/"));
    let size = 0;
    try { size = fs.statSync(full).size; } catch { /* skip */ }
    return { path: relPath, size };
  });

  const label = /colinhacks\/zod/i.test(remoteUrl) ? ZOD_BASELINE.label : path.basename(repoDir);
  return {
    kind: "git-local",
    label: `${label}@${baseCommit.slice(0, 8)}`,
    repoUrl: remoteUrl || ZOD_BASELINE.url,
    baseCommit,
    license: "MIT",
    files,
    truncated: false,
    requests: () => 0,
    async read(relPath) {
      return fs.readFileSync(path.join(repoDir, ...relPath.split("/")), "utf8");
    },
  };
}

export async function runZodFactoryCli(rawOpts = {}) {
  const opts = { ...parseArgs([]), ...rawOpts };
  if (!opts.out) opts.out = path.resolve(opts.repo, "..", "harbor-zod-tasks");
  const source = openGitRepoSource(opts.repo, { allowDirty: opts.allowDirty, ignoreDir: opts.out });
  const client = createResilientClient(process.env, {
    provider: opts.provider,
    model: opts.model,
    builtinFallback: true,
  });

  const localVerify = (args) => verifyTaskInSandbox({ ...args, repoRoot: opts.repo });
  const verifyFn = opts.verifySandbox ? localVerify : null;
  const batch = await runBatchFactory({
    client,
    source,
    count: opts.count,
    focus: opts.focus,
    verify: verifyFn,
    limits: { optimizeQuality: true, targetQuality: 95, maxIterations: 2, parallelCandidates: 1 },
  });

  fs.mkdirSync(opts.out, { recursive: true });
  const existingTests = source.files.filter((f) => isTestPath(f.path)).map((f) => f.path);
  const report = {
    generated_at: new Date().toISOString(),
    repository: source.repoUrl,
    base_commit: source.baseCommit,
    harbor_version: "0.25.x",
    tasks_requested: opts.count,
    tasks_generated: batch.tasks.length,
    suite_metrics: batch.suite_metrics,
    tasks: [],
  };

  let cachedRepoFiles = null;
  const getRepoFiles = async () => {
    if (cachedRepoFiles) return cachedRepoFiles;
    cachedRepoFiles = {};
    for (const f of source.files) {
      if (f.size <= 200_000) try { cachedRepoFiles[f.path] = await source.read(f.path); } catch { /* ignore */ }
    }
    return cachedRepoFiles;
  };

  for (let i = 0; i < batch.tasks.length; i++) {
    const bundle = batch.tasks[i];
    const pkg = buildHarborTaskPackage({
      bundle,
      repoUrl: source.repoUrl,
      baseCommit: source.baseCommit,
      existingTests,
    });
    const folderName = pkg.task_slug.slice(0, 64);
    const taskDir = path.join(opts.out, folderName);
    for (const [relPath, content] of Object.entries(pkg.files)) {
      const dest = path.join(taskDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, "utf8");
      if (/\.sh$/.test(dest)) {
        try { fs.chmodSync(dest, 0o755); } catch { /* windows */ }
      }
    }

    let mutation = { executed: false, killed: false };
    if (opts.mutate && opts.verifySandbox) {
      mutation = await runMutationTest({
        files: await getRepoFiles(),
        tests: bundle.tests,
        solution: bundle.reference_solution,
        existingTestPaths: existingTests,
        verify: localVerify,
      });
    }

    report.tasks.push({
      folder: folderName,
      task_id: bundle.task_spec.task_id,
      title: bundle.task_spec.title,
      category: bundle.task_spec.category,
      quality_score: bundle.audit.quality_score,
      status: bundle.audit.status,
      verification: bundle.audit.verification || null,
      mutation,
      harbor_commands: {
        nop: `harbor run -p "${taskDir}" -a nop -k 1 -o "${path.join(opts.out, "runs", folderName, "nop")}" --no-delete -y`,
        oracle: `harbor run -p "${taskDir}" -a oracle -k 1 -o "${path.join(opts.out, "runs", folderName, "oracle")}" --no-delete -y`,
      },
    });
  }

  fs.writeFileSync(path.join(opts.out, "validation-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(opts.out, "tasks.jsonl"), batch.jsonl + "\n", "utf8");
  return report;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("kode-factory-zod.mjs")) {
  const opts = parseArgs(process.argv.slice(2));
  runZodFactoryCli(opts)
    .then((report) => {
      console.log(`Generated ${report.tasks_generated} Harbor 0.25.x task packages at ${opts.out} (base_commit=${report.base_commit})`);
      for (const t of report.tasks) {
        console.log(` - ${t.folder} [${t.category}] score=${t.quality_score}/100 status=${t.status} mutant_killed=${t.mutation.killed}`);
      }
    })
    .catch((err) => {
      console.error(`KODE_FACTORY CLI error: ${err.message}`);
      process.exit(1);
    });
}
