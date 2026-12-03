// Real Fail-to-Pass (F2P) and Pass-to-Pass (P2P) execution sandbox + local HTTP bridge.
// Multiplexes Ollama (/v1/*) and sandbox test verification (/veriforge/verify) over one Cloudflare Tunnel.
import { spawn as nodeSpawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { safeRepoPath } from "./validate.js";

const MAX_VERIFY_BODY = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function safeEnv(baseEnv = process.env) {
  const keep = ["PATH", "Path", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "PATHEXT", "LANG", "LC_ALL"];
  const env = {};
  for (const k of keep) if (baseEnv[k]) env[k] = baseEnv[k];
  return env;
}

function writeRepoFiles(rootDir, fileMap) {
  for (const [rawPath, content] of Object.entries(fileMap || {})) {
    const rel = safeRepoPath(rawPath);
    if (!rel) throw new Error(`Unsafe path in sandbox: ${rawPath}`);
    const full = path.join(rootDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, String(content ?? ""), "utf8");
  }
}

export function defaultRunCommand(cmd, args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = safeEnv() } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let proc;
    try {
      proc = nodeSpawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, code: null, stdout, stderr: err.message, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGKILL"); } catch { try { proc.kill(); } catch {} }
    }, timeoutMs);
    proc.stdout?.on("data", (d) => { if (stdout.length < 16_000) stdout += d.toString(); });
    proc.stderr?.on("data", (d) => { if (stderr.length < 16_000) stderr += d.toString(); });
    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, stdout, stderr: stderr || err.message, timedOut });
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, code, stdout, stderr, timedOut });
    });
  });
}

export async function detectTestRunner({ files = {}, tests = {}, run = defaultRunCommand, cwd }) {
  const allPaths = [...Object.keys(files), ...Object.keys(tests)];
  const hasPy = Object.keys(tests).some((p) => p.endsWith(".py")) || allPaths.some((p) => p.endsWith(".py"));
  const hasVitest = Object.values(tests).some((s) => /from\s+["']vitest["']/.test(String(s)))
    || Object.keys(tests).some((p) => /\.(test|spec)\.(tsx?)$/.test(p));
  const hasJs = Object.keys(tests).some((p) => /\.(test|spec)\.(m?js)$/.test(p) || p.endsWith(".js") || p.endsWith(".mjs"));

  if (hasPy) {
    const pyBin = process.platform === "win32" ? "python" : "python3";
    const probePy = await run(pyBin, ["--version"], { cwd, timeoutMs: 4000 });
    const bin = probePy.ok ? pyBin : "python";
    const hasPytest = (await run(bin, ["-m", "pytest", "--version"], { cwd, timeoutMs: 4000 })).ok;
    return {
      kind: "python",
      name: hasPytest ? `${bin} -m pytest` : `${bin} -m unittest`,
      cmdFor: (testPaths) => (hasPytest
        ? { cmd: bin, args: ["-m", "pytest", "-q", ...testPaths] }
        : { cmd: bin, args: ["-m", "unittest", ...testPaths] }),
    };
  }

  if (hasVitest) {
    const vitestMjs = path.join(cwd || ".", "node_modules", "vitest", "vitest.mjs");
    if (cwd && fs.existsSync(vitestMjs)) {
      return {
        kind: "vitest",
        name: "node vitest run",
        cmdFor: (testPaths) => ({ cmd: process.execPath || "node", args: [vitestMjs, "run", ...testPaths] }),
      };
    }
    const localVitest = path.join(cwd || ".", "node_modules", ".bin", process.platform === "win32" ? "vitest.cmd" : "vitest");
    if (cwd && fs.existsSync(localVitest)) {
      return {
        kind: "vitest",
        name: "vitest run",
        cmdFor: (testPaths) => ({ cmd: localVitest, args: ["run", ...testPaths] }),
      };
    }
    const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const hasPnpm = (await run(pnpmCmd, ["--version"], { cwd, timeoutMs: 4000 })).ok;
    if (hasPnpm) {
      return {
        kind: "vitest",
        name: "pnpm exec vitest run",
        cmdFor: (testPaths) => ({ cmd: pnpmCmd, args: ["exec", "vitest", "run", ...testPaths] }),
      };
    }
    return null;
  }

  if (hasJs) {
    return {
      kind: "node",
      name: "node --test",
      cmdFor: (testPaths) => ({ cmd: process.execPath || "node", args: ["--test", ...testPaths] }),
    };
  }

  return null;
}

/**
 * Execute Fail-to-Pass (F2P) and Pass-to-Pass (P2P) verification in an isolated temp workspace.
 * - Pre-patch: generated tests must FAIL on the unmodified repository.
 * - Post-patch: generated tests must PASS and existing repository tests must PASS.
 */
export async function verifyTaskInSandbox({
  files = {},
  tests = {},
  solution = {},
  existingTestPaths = [],
  repoRoot = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  run = defaultRunCommand,
  detectRunner = detectTestRunner,
} = {}) {
  const started = Date.now();
  const testPaths = Object.keys(tests || {}).map(safeRepoPath).filter(Boolean);
  if (!testPaths.length) {
    return { ok: false, executed: false, verdict: "NO_TESTS", reason: "No valid test files to execute.", ms: 0 };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "veriforge-verify-"));
  let linkedModules = "";
  try {
    writeRepoFiles(tmpDir, files);
    if (repoRoot) {
      const srcNm = path.join(repoRoot, "node_modules");
      const dstNm = path.join(tmpDir, "node_modules");
      if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
        try {
          fs.symlinkSync(srcNm, dstNm, "junction");
          linkedModules = dstNm;
        } catch { /* ignore if symlink fails */ }
      }
    }
    const runner = await detectRunner({ files, tests, run, cwd: tmpDir });
    if (!runner) {
      return {
        ok: false,
        executed: false,
        verdict: "UNSUPPORTED_RUNTIME",
        reason: "Could not detect a Python or Node.js test runner for these test files.",
        ms: Date.now() - started,
      };
    }

    const baseTests = (existingTestPaths || [])
      .map(safeRepoPath)
      .filter((p) => p && !testPaths.includes(p) && p in files);

    // 1. Baseline P2P check (if repository already has test files)
    let baselinePassed = true;
    let baselineLog = "";
    if (baseTests.length) {
      const spec = runner.cmdFor(baseTests);
      const baseRes = await run(spec.cmd, spec.args, { cwd: tmpDir, timeoutMs });
      baselinePassed = baseRes.ok;
      baselineLog = (baseRes.stdout + "\n" + baseRes.stderr).trim().slice(-2000);
    }

    // 2. Fail-to-Pass (pre-patch): write generated tests without solution; they MUST fail.
    writeRepoFiles(tmpDir, tests);
    const f2pSpec = runner.cmdFor(testPaths);
    const preRes = await run(f2pSpec.cmd, f2pSpec.args, { cwd: tmpDir, timeoutMs });
    const f2pFailedBefore = !preRes.ok;

    // 3. Apply reference solution and run F2P post-patch; they MUST pass.
    writeRepoFiles(tmpDir, solution);
    const postRes = await run(f2pSpec.cmd, f2pSpec.args, { cwd: tmpDir, timeoutMs });
    const f2pPassedAfter = postRes.ok;

    // 4. Pass-to-Pass regression check on existing repository tests
    let p2pPassedAfter = true;
    let p2pLog = "";
    if (baseTests.length) {
      const p2pSpec = runner.cmdFor(baseTests);
      const p2pRes = await run(p2pSpec.cmd, p2pSpec.args, { cwd: tmpDir, timeoutMs });
      p2pPassedAfter = p2pRes.ok;
      p2pLog = (p2pRes.stdout + "\n" + p2pRes.stderr).trim().slice(-2000);
    }

    const verified = f2pFailedBefore && f2pPassedAfter && p2pPassedAfter;
    const failureReasons = [];
    if (!f2pFailedBefore) failureReasons.push("Generated tests unexpectedly PASSED before applying the reference patch (fail-to-pass check failed).");
    if (!f2pPassedAfter) failureReasons.push("Generated tests FAILED after applying the reference patch.");
    if (!p2pPassedAfter) failureReasons.push("Existing repository tests regressed after applying the reference patch.");

    return {
      ok: verified,
      executed: true,
      verdict: verified ? "VERIFIED_F2P_P2P" : "FAILED_VERIFICATION",
      runner: runner.name,
      baseline_passed: baselinePassed,
      f2p_failed_before_patch: f2pFailedBefore,
      f2p_passed_after_patch: f2pPassedAfter,
      p2p_passed_after_patch: p2pPassedAfter,
      reason: failureReasons.join(" ") || "All fail-to-pass and pass-to-pass checks succeeded.",
      logs: {
        pre_patch: (preRes.stdout + "\n" + preRes.stderr).trim().slice(-3000),
        post_patch: (postRes.stdout + "\n" + postRes.stderr).trim().slice(-3000),
        baseline: baselineLog,
        p2p_post_patch: p2pLog,
      },
      ms: Date.now() - started,
    };
  } finally {
    if (linkedModules) { try { fs.unlinkSync(linkedModules); } catch { /* ignore */ } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function timingEqualStr(a, b) {
  const ab = crypto.createHash("sha256").update(String(a || "")).digest();
  const bb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ab, bb);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_VERIFY_BODY) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

/**
 * Start a local HTTP bridge that exposes /veriforge/verify (authenticated) and proxies
 * all OpenAI/Ollama routes (/v1/*, /api/*) to Ollama.
 */
export function startLocalBridge({ ollamaUrl = "http://127.0.0.1:11434", token = "", port = 11435, host = "127.0.0.1", verifyFn = verifyTaskInSandbox } = {}) {
  const upstream = new URL(ollamaUrl);
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/veriforge/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sandbox: true }));
      return;
    }

    if (req.method === "POST" && urlPath === "/veriforge/verify") {
      if (token) {
        const auth = String(req.headers.authorization || "");
        const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!provided || !timingEqualStr(provided, token)) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Unauthorized sandbox verification request." }));
          return;
        }
      }
      try {
        const payload = await readJsonBody(req);
        const result = await verifyFn(payload);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, executed: false, error: err?.message || String(err) }));
      }
      return;
    }

    // Proxy all other requests (Ollama /v1/models, /v1/chat/completions, etc.) to Ollama
    const proxyHeaders = { ...req.headers, host: upstream.host };
    const proxyReq = http.request({
      hostname: upstream.hostname,
      port: Number(upstream.port || 80),
      path: req.url,
      method: req.method,
      headers: proxyHeaders,
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    });
    proxyReq.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Ollama upstream unreachable: ${err.message}` }));
    });
    req.pipe(proxyReq);
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        port: typeof addr === "object" && addr ? addr.port : port,
        url: `http://${host}:${typeof addr === "object" && addr ? addr.port : port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/**
 * Create a deliberately broken mutant of a reference solution by inverting return values or throwing
 * logic inside the newly added section compared to the baseline file.
 */
export function buildMutatedSolution(files = {}, solution = {}) {
  const mutant = { ...solution };
  for (const [p, after] of Object.entries(solution || {})) {
    const before = String(files[p] ?? "");
    const src = String(after ?? "");
    const idx = before && src.startsWith(before.trimEnd()) ? before.trimEnd().length : 0;
    const head = src.slice(0, idx);
    let tail = src.slice(idx);
    const mutated = tail
      .replace(/\breturn\s+([^;\n]+);/g, "return null; /* MUTANT */")
      .replace(/^\s*return\s+(.+)$/gm, "    return None  # MUTANT");
    if (mutated !== tail) {
      mutant[p] = head + mutated;
      return { mutated: true, path: p, solution: mutant };
    }
  }
  return { mutated: false, path: null, solution: mutant };
}

/**
 * Execute mutation testing against a task: verify that the generated F2P tests FAIL (kill the mutant)
 * when a deliberately broken implementation is supplied.
 */
export async function runMutationTest({
  files = {},
  tests = {},
  solution = {},
  existingTestPaths = [],
  verify = verifyTaskInSandbox,
} = {}) {
  const m = buildMutatedSolution(files, solution);
  if (!m.mutated) {
    return { executed: false, killed: false, reason: "Could not synthesize a distinct mutant in added solution lines." };
  }
  const ver = await verify({ files, tests, solution: m.solution, existingTestPaths });
  if (!ver.executed) {
    return { executed: false, killed: false, mutant_file: m.path, reason: ver.reason };
  }
  return {
    executed: true,
    killed: !ver.f2p_passed_after_patch,
    mutant_file: m.path,
    f2p_passed_on_mutant: ver.f2p_passed_after_patch,
    p2p_passed_on_mutant: ver.p2p_passed_after_patch,
    ms: ver.ms,
  };
}
