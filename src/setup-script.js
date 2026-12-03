// Generates self-contained, zero-prerequisite PC setup scripts (.cmd for Windows, .sh for macOS/Linux)
// served to first-time users from the VeriForge web UI.
// Non-technical users can double-click the downloaded file: it installs Node.js, Wrangler, Ollama, and
// cloudflared if missing, picks the best open coding model for their hardware, starts the Cloudflare Tunnel,
// and registers it automatically with the Worker using an auto-generated bearer token.

const RUNNER_SOURCE = String.raw`import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const WORKER_URL = (process.env.VERIFORGE_WORKER_URL || "").trim().replace(/\/+$/, "");
const TUNNEL_TOKEN = (process.env.VERIFORGE_TUNNEL_TOKEN || "").trim();
const LOCAL_ONLY = process.env.VERIFORGE_LOCAL_ONLY === "1" || !WORKER_URL;
const OLLAMA_URL = "http://127.0.0.1:11434";
const BIN_DIR = process.platform === "win32"
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "VeriForge", "bin")
  : path.join(os.homedir(), ".local", "share", "veriforge", "bin");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...opts });
    } catch (error) {
      resolve({ ok: false, code: null, stdout, stderr, error });
      return;
    }
    child.stdout?.on("data", (d) => { stdout += d.toString(); });
    child.stderr?.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (error) => resolve({ ok: false, code: null, stdout, stderr, error }));
    child.on("close", (code) => resolve({ ok: code === 0, code, stdout, stderr, error: null }));
  });
}

function runStream(cmd, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit", windowsHide: true, ...opts });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(cmd + " exited with code " + code))));
  });
}

async function detectHardware() {
  const ramGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
  const cpuCores = Math.max(1, os.cpus().length);
  let gpus = [], unifiedMemory = false;

  const nvidia = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  if (nvidia.ok && nvidia.stdout) {
    for (const line of nvidia.stdout.split(/\r?\n/)) {
      const idx = line.lastIndexOf(",");
      if (idx === -1) continue;
      const name = line.slice(0, idx).trim();
      const mb = Number(line.slice(idx + 1).trim());
      if (name && Number.isFinite(mb) && mb > 0) gpus.push({ name, vramGb: Math.round((mb / 1024) * 10) / 10 });
    }
  }
  if (!gpus.length && process.platform === "darwin" && process.arch === "arm64") {
    unifiedMemory = true;
    gpus = [{ name: "Apple Silicon (unified memory)", vramGb: Math.round(ramGb * 0.75 * 10) / 10 }];
  }
  if (!gpus.length && process.platform === "linux") {
    const rocm = await run("rocm-smi", ["--showmeminfo", "vram", "--json"]);
    if (rocm.ok && rocm.stdout) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(rocm.stdout) || {})) {
          const b = Number(v?.["VRAM Total Memory (B)"] ?? v?.vram_total ?? 0);
          if (b > 0) gpus.push({ name: v?.["Card series"] || k, vramGb: Math.round((b / (1024 ** 3)) * 10) / 10 });
        }
      } catch {}
    }
  }
  const vramGb = Math.round(gpus.reduce((s, g) => s + g.vramGb, 0) * 10) / 10;
  const gpuText = gpus.length ? gpus.map((g) => g.name + " (" + g.vramGb + " GB" + (unifiedMemory ? " unified" : " VRAM") + ")").join(" + ") : "CPU-only";
  return { ramGb, cpuCores, vramGb, summary: gpuText + ", " + ramGb + " GB RAM, " + cpuCores + " cores (" + process.platform + "/" + process.arch + ")" };
}

function selectModel(hw) {
  const g = hw.vramGb || 0, r = hw.ramGb || 0;
  if (g >= 24) return { model: "qwen2.5-coder:32b", ctx: 32768 };
  if (g >= 12) return { model: "qwen2.5-coder:14b", ctx: 32768 };
  if (g >= 6) return { model: "qwen2.5-coder:7b", ctx: 32768 };
  if (g >= 3) return { model: "qwen2.5-coder:3b", ctx: 16384 };
  if (r >= 16) return { model: "qwen2.5-coder:7b", ctx: 16384 };
  if (r >= 8) return { model: "qwen2.5-coder:3b", ctx: 16384 };
  return { model: "qwen2.5-coder:1.5b", ctx: 8192 };
}

async function findTool(tool) {
  const res = await run(process.platform === "win32" ? "where.exe" : "which", [tool]);
  if (res.ok && res.stdout.trim()) return res.stdout.trim().split(/\r?\n/)[0].trim();
  const exe = process.platform === "win32" ? tool + ".exe" : tool;
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const candidates = process.platform === "win32"
    ? [
        path.join(BIN_DIR, exe),
        path.join(local, "Programs", "Ollama", "ollama.exe"),
        path.join(pf, "Ollama", "ollama.exe"),
        path.join(pf, "cloudflared", "cloudflared.exe"),
        path.join(pf86, "cloudflared", "cloudflared.exe"),
        path.join(local, "Microsoft", "WinGet", "Links", exe),
      ]
    : [path.join(BIN_DIR, tool), "/opt/homebrew/bin/" + tool, "/usr/local/bin/" + tool, path.join(os.homedir(), ".local", "bin", tool)];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return null;
}

async function downloadFile(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to download " + url + " (HTTP " + res.status + ")");
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  if (process.platform !== "win32") fs.chmodSync(dest, 0o755);
}

async function ensureOllama() {
  const existing = await findTool("ollama");
  if (existing) return existing;
  console.log("Installing Ollama...");
  if (process.platform === "win32") {
    const hasWinget = (await run("where.exe", ["winget"])).ok;
    if (hasWinget) {
      await runStream("winget", ["install", "--id", "Ollama.Ollama", "-e", "--accept-package-agreements", "--accept-source-agreements"]).catch(() => {});
    }
    if (!(await findTool("ollama"))) {
      const setupExe = path.join(os.tmpdir(), "OllamaSetup.exe");
      await downloadFile("https://ollama.com/download/OllamaSetup.exe", setupExe);
      await runStream(setupExe, ["/VERYSILENT", "/NORESTART"]);
    }
  } else if (process.platform === "darwin") {
    if ((await run("which", ["brew"])).ok) await runStream("brew", ["install", "ollama"]);
    else throw new Error("Homebrew not found. Please install Ollama from https://ollama.com/download/mac and re-run.");
  } else {
    await runStream("sh", ["-c", "curl -fsSL https://ollama.com/install.sh | sh"]);
  }
  const found = await findTool("ollama");
  if (!found) throw new Error("Ollama could not be located after installation. Install from https://ollama.com/download");
  return found;
}

async function ensureCloudflared() {
  const existing = await findTool("cloudflared");
  if (existing) return existing;
  console.log("Installing cloudflared...");
  if (process.platform === "win32") {
    const hasWinget = (await run("where.exe", ["winget"])).ok;
    if (hasWinget) {
      await runStream("winget", ["install", "--id", "Cloudflare.cloudflared", "-e", "--accept-package-agreements", "--accept-source-agreements"]).catch(() => {});
    }
    if (!(await findTool("cloudflared"))) {
      const arch = process.arch === "arm64" ? "arm64" : "amd64";
      await downloadFile("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-" + arch + ".exe", path.join(BIN_DIR, "cloudflared.exe"));
    }
  } else if (process.platform === "darwin") {
    if ((await run("which", ["brew"])).ok) await runStream("brew", ["install", "cloudflared"]);
    else {
      const arch = process.arch === "arm64" ? "arm64" : "amd64";
      const tgz = path.join(os.tmpdir(), "cloudflared.tgz");
      await downloadFile("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-" + arch + ".tgz", tgz);
      fs.mkdirSync(BIN_DIR, { recursive: true });
      await runStream("tar", ["-xzf", tgz, "-C", BIN_DIR]);
    }
  } else {
    const arch = process.arch === "arm64" ? "arm64" : "amd64";
    await downloadFile("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-" + arch, path.join(BIN_DIR, "cloudflared"));
  }
  const found = await findTool("cloudflared");
  if (!found) throw new Error("cloudflared could not be located after installation.");
  return found;
}

async function isOllamaUp() {
  try { return (await fetch(OLLAMA_URL + "/api/tags", { signal: AbortSignal.timeout(2000) })).ok; }
  catch { return false; }
}

async function startOllama(ollamaBin, ctx) {
  if (await isOllamaUp()) return { started: false, proc: null };
  const proc = spawn(ollamaBin, ["serve"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, OLLAMA_CONTEXT_LENGTH: String(ctx), OLLAMA_HOST: "127.0.0.1:11434" },
  });
  for (let i = 0; i < 60; i++) {
    if (await isOllamaUp()) return { started: true, proc };
    await sleep(300);
  }
  throw new Error("Timed out waiting for Ollama to start.");
}

function safeRelPath(p) {
  if (typeof p !== "string" || !p || p.length > 200 || p.startsWith("/") || p.includes("\\") || p.includes("\0") || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split("/");
  if (parts.some((s) => !s || s === "." || s === "..") || parts[0] === ".git") return null;
  return parts.join("/");
}

function writeSandboxFiles(rootDir, map) {
  for (const [rp, content] of Object.entries(map || {})) {
    const rel = safeRelPath(rp);
    if (!rel) throw new Error("Unsafe path: " + rp);
    const full = path.join(rootDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, String(content ?? ""), "utf8");
  }
}

async function verifySandbox({ files = {}, tests = {}, solution = {}, existingTestPaths = [] }) {
  const started = Date.now();
  const testPaths = Object.keys(tests || {}).map(safeRelPath).filter(Boolean);
  if (!testPaths.length) return { ok: false, executed: false, verdict: "NO_TESTS", reason: "No test files provided." };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-verify-"));
  const safeEnv = {};
  for (const k of ["PATH", "Path", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "PATHEXT", "LANG"]) {
    if (process.env[k]) safeEnv[k] = process.env[k];
  }
  const execTest = (cmd, args) => run(cmd, args, { cwd: tmpDir, env: safeEnv });
  try {
    writeSandboxFiles(tmpDir, files);
    const hasPy = testPaths.some((p) => p.endsWith(".py")) || Object.keys(files).some((p) => p.endsWith(".py"));
    let cmdFor = null, runnerName = "";
    if (hasPy) {
      const py = process.platform === "win32" ? "python" : "python3";
      const bin = (await execTest(py, ["--version"])).ok ? py : "python";
      const hasPytest = (await execTest(bin, ["-m", "pytest", "--version"])).ok;
      runnerName = hasPytest ? bin + " -m pytest" : bin + " -m unittest";
      cmdFor = (tp) => (hasPytest ? [bin, ["-m", "pytest", "-q", ...tp]] : [bin, ["-m", "unittest", ...tp]]);
    } else if (testPaths.some((p) => /\.(m?js)$/.test(p))) {
      runnerName = "node --test";
      cmdFor = (tp) => [process.execPath, ["--test", ...tp]];
    }
    if (!cmdFor) return { ok: false, executed: false, verdict: "UNSUPPORTED_RUNTIME", reason: "No Python or Node.js test runner matched." };

    const baseTests = (existingTestPaths || []).map(safeRelPath).filter((p) => p && !testPaths.includes(p) && p in files);
    let baselinePassed = true;
    if (baseTests.length) baselinePassed = (await execTest(...cmdFor(baseTests))).ok;
    writeSandboxFiles(tmpDir, tests);
    const pre = await execTest(...cmdFor(testPaths));
    writeSandboxFiles(tmpDir, solution);
    const post = await execTest(...cmdFor(testPaths));
    let p2pAfter = true;
    if (baseTests.length) p2pAfter = (await execTest(...cmdFor(baseTests))).ok;
    const f2pBefore = !pre.ok, f2pAfter = post.ok, ok = f2pBefore && f2pAfter && p2pAfter;
    const reasons = [];
    if (!f2pBefore) reasons.push("Tests passed before applying reference patch.");
    if (!f2pAfter) reasons.push("Tests failed after applying reference patch.");
    if (!p2pAfter) reasons.push("Existing tests regressed after applying reference patch.");
    return {
      ok, executed: true, verdict: ok ? "VERIFIED_F2P_P2P" : "FAILED_VERIFICATION", runner: runnerName,
      baseline_passed: baselinePassed, f2p_failed_before_patch: f2pBefore, f2p_passed_after_patch: f2pAfter, p2p_passed_after_patch: p2pAfter,
      reason: reasons.join(" ") || "All fail-to-pass and pass-to-pass checks succeeded.",
      logs: { pre_patch: (pre.stdout + "\n" + pre.stderr).trim().slice(-3000), post_patch: (post.stdout + "\n" + post.stderr).trim().slice(-3000) },
      ms: Date.now() - started,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function startBridge() {
  const upstream = new URL(OLLAMA_URL);
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/veriforge/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sandbox: true }));
      return;
    }
    if (req.method === "POST" && urlPath === "/veriforge/verify") {
      if (TUNNEL_TOKEN) {
        const auth = String(req.headers.authorization || "");
        const got = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const h1 = crypto.createHash("sha256").update(got).digest();
        const h2 = crypto.createHash("sha256").update(TUNNEL_TOKEN).digest();
        if (!got || !crypto.timingSafeEqual(h1, h2)) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
          return;
        }
      }
      const chunks = [];
      let total = 0;
      req.on("data", (c) => { total += c.length; if (total <= 10 * 1024 * 1024) chunks.push(c); });
      req.on("end", async () => {
        try {
          const out = await verifySandbox(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(out));
        } catch (err) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, executed: false, error: err?.message || String(err) }));
        }
      });
      return;
    }
    const proxy = http.request({ hostname: upstream.hostname, port: Number(upstream.port), path: req.url, method: req.method, headers: { ...req.headers, host: upstream.host } }, (pr) => {
      res.writeHead(pr.statusCode || 502, pr.headers);
      pr.pipe(res);
    });
    proxy.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end(e.message); });
    req.pipe(proxy);
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      resolve({ url: "http://127.0.0.1:" + a.port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function startTunnel(cfBin, localUrl) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cfBin, ["tunnel", "--url", localUrl, "--http-host-header", "localhost:11434"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let done = false, tail = "";
    const timer = setTimeout(() => { if (!done) { done = true; proc.kill(); reject(new Error("Timed out waiting for Cloudflare Tunnel URL.")); } }, 30_000);
    const onData = (chunk) => {
      if (done) return;
      tail = (tail + chunk.toString()).slice(-2000);
      const m = tail.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i);
      if (m) { done = true; clearTimeout(timer); resolve({ url: m[0].toLowerCase(), proc }); }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("error", (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
    proc.on("close", (c) => { if (!done) { done = true; clearTimeout(timer); reject(new Error("cloudflared exited (" + c + "): " + tail.trim())); } });
  });
}

async function main() {
  const hw = await detectHardware();
  const sel = selectModel(hw);
  console.log("Hardware: " + hw.summary);
  console.log("Selected model: " + sel.model + " (context " + sel.ctx + ")");

  const ollamaBin = await ensureOllama();
  const ollama = await startOllama(ollamaBin, sel.ctx);
  console.log("Pulling " + sel.model + " (this only downloads once)...");
  await runStream(ollamaBin, ["pull", sel.model]);

  if (LOCAL_ONLY) {
    console.log("\nReady! Local model " + sel.model + " is running at " + OLLAMA_URL + "/v1");
    if (ollama.started) console.log("Keep this window open, or press Ctrl+C to stop.");
    return;
  }

  const cfBin = await ensureCloudflared();
  const bridge = await startBridge();
  console.log("Starting Cloudflare Tunnel (LLM + F2P/P2P Sandbox)...");
  const tunnel = await startTunnel(cfBin, bridge.url);
  for (let i = 0; i < 10; i++) {
    try { if ((await fetch(tunnel.url + "/v1/models", { signal: AbortSignal.timeout(4000) })).ok) break; } catch {}
    await sleep(1500);
  }

  console.log("Registering tunnel with " + WORKER_URL + "...");
  const regRes = await fetch(WORKER_URL + "/api/tunnel", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + TUNNEL_TOKEN },
    body: JSON.stringify({ url: tunnel.url + "/v1", model: sel.model, ctx: sel.ctx, hardware: hw.summary, sandbox: true }),
  });
  const regBody = await regRes.json().catch(() => ({}));
  if (!regRes.ok) throw new Error(regBody.error || ("Registration failed (HTTP " + regRes.status + ")"));

  console.log("\n============================================================");
  console.log("  Connected! " + sel.model + " + F2P/P2P Sandbox active.");
  console.log("  Return to your browser and click 'Use Local Model'.");
  console.log("  Keep this window open while generating; press Ctrl+C to stop.");
  console.log("============================================================\n");

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nDisconnecting tunnel from KODE_FACTORY...");
    await fetch(WORKER_URL + "/api/tunnel", {
      method: "DELETE",
      headers: { authorization: "Bearer " + TUNNEL_TOKEN },
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
    try { tunnel.proc?.kill?.(); } catch {}
    try { await bridge.close(); } catch {}
    if (ollama.started) try { ollama.proc?.kill?.(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  tunnel.proc.on("close", () => stop());
}

main().catch((err) => { console.error("\nError: " + (err?.message || err)); process.exit(1); });
`;

function toBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function toBase64Utf16Le(text) {
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = (code >> 8) & 0xff;
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

const WIN_PS_BOOTSTRAP = `
$ErrorActionPreference = 'Stop'
$vfDir = Join-Path $env:LOCALAPPDATA 'VeriForge'
New-Item -ItemType Directory -Force -Path $vfDir | Out-Null

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host 'Installing Node.js LTS...'
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
  }
  $env:PATH = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') + ';C:\\Program Files\\nodejs;' + $env:PATH
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $ver = 'v22.14.0'
    try {
      $idx = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 10
      $lts = $idx | Where-Object { $_.lts -and $_.version -like 'v22.*' } | Select-Object -First 1
      if ($lts) { $ver = $lts.version }
    } catch {}
    $zip = Join-Path $env:TEMP 'node-lts.zip'
    Invoke-WebRequest -UseBasicParsing -Uri ("https://nodejs.org/dist/$ver/node-$ver-win-$arch.zip") -OutFile $zip
    Expand-Archive -Force -Path $zip -DestinationPath $vfDir
    $env:PATH = (Join-Path $vfDir "node-$ver-win-$arch") + ';' + $env:PATH
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  }
}
if (-not $nodeCmd) { throw 'Node.js could not be found after installation. Please re-run this script.' }

$nodeDir = Split-Path $nodeCmd.Source -Parent
$npmCmd = Join-Path $nodeDir 'npm.cmd'
$toolsDir = Join-Path $vfDir 'tools'
$wranglerBin = Join-Path $toolsDir 'node_modules\\.bin\\wrangler.cmd'
if ((-not (Get-Command wrangler -ErrorAction SilentlyContinue)) -and (Test-Path $npmCmd) -and (-not (Test-Path $wranglerBin))) {
  Write-Host 'Installing Wrangler CLI (one-time)...'
  New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
  try { & $npmCmd install --prefix $toolsDir wrangler --no-audit --no-fund 2>$null | Out-Null } catch {}
}
if (Test-Path (Join-Path $toolsDir 'node_modules\\.bin')) {
  $env:PATH = (Join-Path $toolsDir 'node_modules\\.bin') + ';' + $env:PATH
}

$runner = Join-Path $vfDir 'veriforge-runner.mjs'
[IO.File]::WriteAllBytes($runner, [Convert]::FromBase64String($env:VERIFORGE_RUNNER_B64))
& $nodeCmd.Source $runner
exit $LASTEXITCODE
`.trim();

const cleanEnvVal = (s) => String(s || "").replace(/[\r\n]/g, "").trim();

/**
 * Build standalone Windows (.cmd) and macOS/Linux (.sh) installers that ensure Node.js, Wrangler,
 * Ollama, and cloudflared are installed, pull the hardware-matched model, and register with the Worker.
 */
export function buildSetupScripts({ workerUrl = "", token = "", localOnly = false } = {}) {
  const url = cleanEnvVal(workerUrl);
  const tok = cleanEnvVal(token);
  const b64 = toBase64Utf8(RUNNER_SOURCE);
  const psEncoded = toBase64Utf16Le(WIN_PS_BOOTSTRAP);
  const localFlag = localOnly || !url ? "1" : "0";

  const windows = [
    "@echo off",
    "setlocal EnableExtensions",
    `set "VERIFORGE_WORKER_URL=${url}"`,
    `set "VERIFORGE_TUNNEL_TOKEN=${tok}"`,
    `set "VERIFORGE_LOCAL_ONLY=${localFlag}"`,
    `set "VERIFORGE_RUNNER_B64=${b64}"`,
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${psEncoded}`,
    "if errorlevel 1 (",
    "  echo.",
    "  echo Setup failed. See the message above.",
    "  pause",
    "  exit /b 1",
    ")",
    "",
  ].join("\r\n");

  const unix = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `export VERIFORGE_WORKER_URL="${url.replace(/"/g, '\\"')}"`,
    `export VERIFORGE_TUNNEL_TOKEN="${tok.replace(/"/g, '\\"')}"`,
    `export VERIFORGE_LOCAL_ONLY="${localFlag}"`,
    `VERIFORGE_RUNNER_B64="${b64}"`,
    'VF_DIR="${HOME}/.local/share/veriforge"',
    'mkdir -p "${VF_DIR}/bin" "${VF_DIR}/tools"',
    'export PATH="${VF_DIR}/bin:${VF_DIR}/tools/node_modules/.bin:${PATH}"',
    "",
    "if ! command -v node >/dev/null 2>&1; then",
    '  echo "Installing Node.js LTS..."',
    '  OS="$(uname -s)"',
    '  ARCH="$(uname -m)"',
    '  if [ "${OS}" = "Darwin" ] && command -v brew >/dev/null 2>&1; then',
    "    brew install node",
    "  else",
    '    NODE_VER="v22.14.0"',
    '    NODE_OS="linux"',
    '    [ "${OS}" = "Darwin" ] && NODE_OS="darwin"',
    '    NODE_ARCH="x64"',
    '    if [ "${ARCH}" = "arm64" ] || [ "${ARCH}" = "aarch64" ]; then NODE_ARCH="arm64"; fi',
    '    TAR_URL="https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-${NODE_OS}-${NODE_ARCH}.tar.gz"',
    '    curl -fsSL "${TAR_URL}" | tar -xz -C "${VF_DIR}"',
    '    export PATH="${VF_DIR}/node-${NODE_VER}-${NODE_OS}-${NODE_ARCH}/bin:${PATH}"',
    "  fi",
    "fi",
    "",
    'if ! command -v wrangler >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then',
    '  echo "Installing Wrangler CLI (one-time)..."',
    '  npm install --prefix "${VF_DIR}/tools" wrangler --no-audit --no-fund >/dev/null 2>&1 || true',
    "fi",
    "",
    'RUNNER="${VF_DIR}/veriforge-runner.mjs"',
    'node -e "require(\'fs\').writeFileSync(process.argv[1], Buffer.from(process.argv[2], \'base64\'))" "${RUNNER}" "${VERIFORGE_RUNNER_B64}"',
    'exec node "${RUNNER}"',
    "",
  ].join("\n");

  return {
    windows,
    unix,
    filenameWin: "veriforge-connect.cmd",
    filenameUnix: "veriforge-connect.sh",
  };
}

const WIN_KV_PS = `
$ErrorActionPreference = 'Stop'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'Node.js is required. Run veriforge-connect.cmd or install Node.js 20+ from https://nodejs.org.' }
$nodeDir = Split-Path $nodeCmd.Source -Parent
$env:PATH = "$nodeDir;$env:PATH"
$npxCmd = Join-Path $nodeDir 'npx.cmd'
if (-not (Test-Path $npxCmd)) { $npxCmd = 'npx' }

$dir = Get-Location
if (-not (Test-Path (Join-Path $dir 'wrangler.toml'))) {
  $guess = Join-Path $env:USERPROFILE '.gemini\\antigravity\\scratch\\veriforge-cloudflare'
  if (Test-Path (Join-Path $guess 'wrangler.toml')) { $dir = $guess }
  else {
    $entered = Read-Host 'Enter full path to your veriforge-cloudflare folder (containing wrangler.toml)'
    if (-not $entered -or -not (Test-Path (Join-Path $entered 'wrangler.toml'))) { throw 'wrangler.toml not found in that folder.' }
    $dir = $entered
  }
}
Set-Location $dir
Write-Host "Using project folder: $dir"

$toml = Get-Content 'wrangler.toml' -Raw
if ($toml -notmatch '(?m)^\\[\\[kv_namespaces\\]\\]') {
  Write-Host 'Creating Cloudflare KV namespace STATE...'
  $out = & $npxCmd wrangler kv namespace create STATE 2>&1 | Out-String
  Write-Host $out
  $m = [regex]::Match($out, 'id\\s*=\\s*"([a-f0-9]+)"')
  if (-not $m.Success) {
    Write-Host 'Logging in to Cloudflare first...'
    & $npxCmd wrangler login
    $out = & $npxCmd wrangler kv namespace create STATE 2>&1 | Out-String
    Write-Host $out
    $m = [regex]::Match($out, 'id\\s*=\\s*"([a-f0-9]+)"')
  }
  if (-not $m.Success) { throw 'Could not read KV namespace ID from wrangler output.' }
  $kvId = $m.Groups[1].Value
  $toml = $toml + "\`r\`n[[kv_namespaces]]\`r\`nbinding = \`"STATE\`"\`r\`nid = \`"$kvId\`"\`r\`n"
  Set-Content -Path 'wrangler.toml' -Value $toml -NoNewline
  Write-Host "Updated wrangler.toml with STATE KV id $kvId"
} else {
  Write-Host 'wrangler.toml already has [[kv_namespaces]] configured.'
}

Write-Host 'Deploying Worker...'
& $npxCmd wrangler deploy
if ($LASTEXITCODE -ne 0) { throw 'wrangler deploy failed.' }
Write-Host 'Done! Refresh the VeriForge web page to connect automatically.'
`.trim();

/**
 * Build standalone Windows (.cmd) and macOS/Linux (.sh) scripts that create the STATE KV namespace,
 * bind it in wrangler.toml, and redeploy the Worker.
 */
export function buildKvSetupScripts() {
  const psEncoded = toBase64Utf16Le(WIN_KV_PS);
  const windows = [
    "@echo off",
    "setlocal EnableExtensions",
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${psEncoded}`,
    "if errorlevel 1 (",
    "  echo.",
    "  echo KV setup failed. See the message above.",
    "  pause",
    "  exit /b 1",
    ")",
    "pause",
    "",
  ].join("\r\n");

  const unix = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'DIR="$(pwd)"',
    'if [ ! -f "${DIR}/wrangler.toml" ]; then',
    '  read -r -p "Enter path to your veriforge-cloudflare folder: " DIR',
    "fi",
    'cd "${DIR}"',
    'if ! grep -q "^\\[\\[kv_namespaces\\]\\]" wrangler.toml; then',
    '  echo "Creating Cloudflare KV namespace STATE..."',
    '  OUT="$(npx wrangler kv namespace create STATE 2>&1 || (npx wrangler login && npx wrangler kv namespace create STATE 2>&1))"',
    '  echo "${OUT}"',
    '  KV_ID="$(echo "${OUT}" | sed -n \'s/.*id = "\\([a-f0-9]*\\)".*/\\1/p\' | head -n1)"',
    '  if [ -z "${KV_ID}" ]; then echo "Could not parse KV id" >&2; exit 1; fi',
    '  printf \'\\n[[kv_namespaces]]\\nbinding = "STATE"\\nid = "%s"\\n\' "${KV_ID}" >> wrangler.toml',
    "fi",
    "npx wrangler deploy",
    "",
  ].join("\n");

  return {
    windows,
    unix,
    filenameWin: "veriforge-setup-kv.cmd",
    filenameUnix: "veriforge-setup-kv.sh",
  };
}

const WIN_DB_PS = `
$ErrorActionPreference = 'Stop'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'Node.js is required. Run veriforge-connect.cmd or install Node.js 20+ from https://nodejs.org.' }
$nodeDir = Split-Path $nodeCmd.Source -Parent
$env:PATH = "$nodeDir;$env:PATH"
$npxCmd = Join-Path $nodeDir 'npx.cmd'
if (-not (Test-Path $npxCmd)) { $npxCmd = 'npx' }

$dir = Get-Location
if (-not (Test-Path (Join-Path $dir 'wrangler.toml'))) {
  $guess = Join-Path $env:USERPROFILE '.gemini\\antigravity\\scratch\\veriforge-cloudflare'
  if (Test-Path (Join-Path $guess 'wrangler.toml')) { $dir = $guess }
  else {
    $entered = Read-Host 'Enter full path to your veriforge-cloudflare folder (containing wrangler.toml)'
    if (-not $entered -or -not (Test-Path (Join-Path $entered 'wrangler.toml'))) { throw 'wrangler.toml not found in that folder.' }
    $dir = $entered
  }
}
Set-Location $dir
Write-Host "Using project folder: $dir"

$toml = Get-Content 'wrangler.toml' -Raw
if ($toml -notmatch '(?m)^\\[\\[d1_databases\\]\\]') {
  Write-Host 'Creating Cloudflare D1 SQLite database veriforge-db...'
  $out = & $npxCmd wrangler d1 create veriforge-db 2>&1 | Out-String
  Write-Host $out
  $m = [regex]::Match($out, 'database_id\\s*=\\s*"([a-f0-9-]+)"')
  if (-not $m.Success) {
    Write-Host 'Logging in to Cloudflare first...'
    & $npxCmd wrangler login
    $out = & $npxCmd wrangler d1 create veriforge-db 2>&1 | Out-String
    Write-Host $out
    $m = [regex]::Match($out, 'database_id\\s*=\\s*"([a-f0-9-]+)"')
  }
  if (-not $m.Success) { throw 'Could not read database_id from wrangler output.' }
  $dbId = $m.Groups[1].Value
  $toml = $toml + "\`r\`n[[d1_databases]]\`r\`nbinding = \`"DB\`"\`r\`ndatabase_name = \`"veriforge-db\`"\`r\`ndatabase_id = \`"$dbId\`"\`r\`n"
  Set-Content -Path 'wrangler.toml' -Value $toml -NoNewline
  Write-Host "Updated wrangler.toml with D1 SQLite database_id $dbId"
} else {
  Write-Host 'wrangler.toml already has [[d1_databases]] configured.'
}

Write-Host 'Deploying Worker...'
& $npxCmd wrangler deploy
if ($LASTEXITCODE -ne 0) { throw 'wrangler deploy failed.' }
Write-Host 'Done! Refresh KODE_FACTORY to use persistent SQLite storage.'
`.trim();

/**
 * Build standalone Windows (.cmd) and macOS/Linux (.sh) scripts that create the Cloudflare D1 SQLite database,
 * bind it as `DB` in wrangler.toml, and redeploy the Worker.
 */
export function buildDbSetupScripts() {
  const psEncoded = toBase64Utf16Le(WIN_DB_PS);
  const windows = [
    "@echo off",
    "setlocal EnableExtensions",
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${psEncoded}`,
    "if errorlevel 1 (",
    "  echo.",
    "  echo SQLite D1 setup failed. See the message above.",
    "  pause",
    "  exit /b 1",
    ")",
    "pause",
    "",
  ].join("\r\n");

  const unix = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'DIR="$(pwd)"',
    'if [ ! -f "${DIR}/wrangler.toml" ]; then',
    '  read -r -p "Enter path to your veriforge-cloudflare folder: " DIR',
    "fi",
    'cd "${DIR}"',
    'if ! grep -q "^\\[\\[d1_databases\\]\\]" wrangler.toml; then',
    '  echo "Creating Cloudflare D1 SQLite database veriforge-db..."',
    '  OUT="$(npx wrangler d1 create veriforge-db 2>&1 || (npx wrangler login && npx wrangler d1 create veriforge-db 2>&1))"',
    '  echo "${OUT}"',
    '  DB_ID="$(echo "${OUT}" | sed -n \'s/.*database_id = "\\([a-f0-9-]*\\)".*/\\1/p\' | head -n1)"',
    '  if [ -z "${DB_ID}" ]; then echo "Could not parse database_id" >&2; exit 1; fi',
    '  printf \'\\n[[d1_databases]]\\nbinding = "DB"\\ndatabase_name = "veriforge-db"\\ndatabase_id = "%s"\\n\' "${DB_ID}" >> wrangler.toml',
    "fi",
    "npx wrangler deploy",
    "",
  ].join("\n");

  return {
    windows,
    unix,
    filenameWin: "veriforge-setup-db.cmd",
    filenameUnix: "veriforge-setup-db.sh",
  };
}
