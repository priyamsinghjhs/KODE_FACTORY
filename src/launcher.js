// PC-side launcher for VeriForge's free local-GPU fallback and standalone local execution:
//   1. Detect hardware (GPU VRAM / Apple Silicon unified memory / RAM) and pick a coding model
//   2. Install Ollama and cloudflared (plus Node.js / Wrangler when requested) if missing
//   3. Start Ollama (if not already running), pull the chosen model, and optionally start a Cloudflare quick tunnel
//   4. Register the tunnel URL and model with the deployed Worker so no URLs or config files are copied
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startLocalBridge } from "./sandbox.js";

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const TRYCLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i;

export const MANUAL_URLS = {
  ollama: "https://ollama.com/download",
  cloudflared: "https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/",
  node: "https://nodejs.org/en/download",
  wrangler: "https://developers.cloudflare.com/workers/wrangler/install-and-update/",
};

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function defaultRun(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = nodeSpawn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...opts,
      });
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

export function defaultRunStream(cmd, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn(cmd, args, { stdio: "inherit", windowsHide: true, ...opts });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

function parseNvidiaSmi(stdout) {
  const gpus = [];
  for (const raw of String(stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const idx = line.lastIndexOf(",");
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim();
    const mb = Number(line.slice(idx + 1).trim());
    if (name && Number.isFinite(mb) && mb > 0) {
      gpus.push({ name, vramGb: Math.round((mb / 1024) * 10) / 10 });
    }
  }
  return gpus;
}

function parseRocmSmi(stdout) {
  try {
    const data = JSON.parse(stdout);
    const gpus = [];
    for (const [key, val] of Object.entries(data || {})) {
      const bytes = Number(val?.["VRAM Total Memory (B)"] ?? val?.vram_total ?? 0);
      if (Number.isFinite(bytes) && bytes > 0) {
        gpus.push({ name: val?.["Card series"] || key, vramGb: Math.round((bytes / (1024 ** 3)) * 10) / 10 });
      }
    }
    return gpus;
  } catch {
    return [];
  }
}

/** Detect CPU cores, system RAM, and GPU / unified VRAM. */
export async function detectHardware(deps = {}) {
  const platform = deps.platform || process.platform;
  const arch = deps.arch || process.arch;
  const totalmem = deps.totalmem || os.totalmem;
  const cpus = deps.cpus || os.cpus;
  const run = deps.run || defaultRun;

  const ramGb = Math.round((totalmem() / (1024 ** 3)) * 10) / 10;
  const cpuCores = Math.max(1, (cpus() || []).length);

  let gpus = [];
  let unifiedMemory = false;

  const nvidia = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  if (nvidia.ok && nvidia.stdout) {
    gpus = parseNvidiaSmi(nvidia.stdout);
  }

  if (!gpus.length && platform === "darwin" && arch === "arm64") {
    unifiedMemory = true;
    const usableGb = Math.round(ramGb * 0.75 * 10) / 10;
    gpus = [{ name: "Apple Silicon (unified memory)", vramGb: usableGb }];
  }

  if (!gpus.length && platform === "linux") {
    const rocm = await run("rocm-smi", ["--showmeminfo", "vram", "--json"]);
    if (rocm.ok && rocm.stdout) gpus = parseRocmSmi(rocm.stdout);
  }

  const vramGb = Math.round(gpus.reduce((sum, g) => sum + g.vramGb, 0) * 10) / 10;
  const gpuText = gpus.length
    ? gpus.map((g) => `${g.name} (${g.vramGb} GB${unifiedMemory ? " unified" : " VRAM"})`).join(" + ")
    : "CPU-only";
  const summary = `${gpuText}, ${ramGb} GB RAM, ${cpuCores} cores (${platform}/${arch})`;

  return { platform, arch, ramGb, cpuCores, gpus, vramGb, unifiedMemory, summary };
}

/** Pick the strongest Qwen2.5-Coder model and context budget that fits comfortably. */
export function selectModelForHardware(hw, overrideModel = "") {
  const override = String(overrideModel || "").trim();
  if (override) {
    return { model: override, ctx: 32768, reason: "user-specified model" };
  }
  const gpuGb = hw?.vramGb || 0;
  const ramGb = hw?.ramGb || 0;

  if (gpuGb >= 24) {
    return { model: "qwen2.5-coder:32b", ctx: 32768, reason: `${gpuGb} GB GPU memory fits the 32B coding model` };
  }
  if (gpuGb >= 12) {
    return { model: "qwen2.5-coder:14b", ctx: 32768, reason: `${gpuGb} GB GPU memory fits the 14B coding model` };
  }
  if (gpuGb >= 6) {
    return { model: "qwen2.5-coder:7b", ctx: 32768, reason: `${gpuGb} GB GPU memory fits the 7B coding model` };
  }
  if (gpuGb >= 3) {
    return { model: "qwen2.5-coder:3b", ctx: 16384, reason: `${gpuGb} GB GPU memory fits the 3B coding model` };
  }
  if (ramGb >= 16) {
    return { model: "qwen2.5-coder:7b", ctx: 16384, reason: `CPU-only with ${ramGb} GB RAM fits the 7B coding model (slower than GPU)` };
  }
  if (ramGb >= 8) {
    return { model: "qwen2.5-coder:3b", ctx: 16384, reason: `CPU-only with ${ramGb} GB RAM fits the 3B coding model` };
  }
  return { model: "qwen2.5-coder:1.5b", ctx: 8192, reason: `Compact 1.5B model for ${ramGb} GB RAM` };
}

function candidatePaths(tool, platform, env, homeDir) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    if (tool === "ollama") {
      return [
        path.join(local, "Programs", "Ollama", "ollama.exe"),
        path.join(pf, "Ollama", "ollama.exe"),
      ];
    }
    if (tool === "node") {
      return [path.join(pf, "nodejs", "node.exe")];
    }
    if (tool === "wrangler") {
      return [
        path.join(local, "VeriForge", "tools", "node_modules", ".bin", "wrangler.cmd"),
        path.join(env.APPDATA || path.join(homeDir, "AppData", "Roaming"), "npm", "wrangler.cmd"),
      ];
    }
    return [
      path.join(local, "VeriForge", "bin", "cloudflared.exe"),
      path.join(pf, "cloudflared", "cloudflared.exe"),
      path.join(pf86, "cloudflared", "cloudflared.exe"),
      path.join(local, "Microsoft", "WinGet", "Links", "cloudflared.exe"),
    ];
  }
  if (platform === "darwin") {
    return [
      path.join(homeDir, ".local", "share", "veriforge", "bin", tool),
      `/opt/homebrew/bin/${tool}`,
      `/usr/local/bin/${tool}`,
      path.join(homeDir, ".local", "bin", tool),
    ];
  }
  return [
    path.join(homeDir, ".local", "share", "veriforge", "bin", tool),
    `/usr/local/bin/${tool}`,
    `/usr/bin/${tool}`,
    path.join(homeDir, ".local", "bin", tool),
  ];
}

/** Locate an installed CLI binary on PATH or in standard platform install directories. */
export async function findTool(tool, deps = {}) {
  if (!["ollama", "cloudflared", "node", "wrangler"].includes(tool)) throw new Error(`Unsupported tool "${tool}".`);
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const run = deps.run || defaultRun;
  const exists = deps.exists || fs.existsSync;

  const lookupCmd = platform === "win32" ? "where.exe" : "which";
  const res = await run(lookupCmd, [tool]);
  if (res.ok && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0].trim();
  }
  for (const p of candidatePaths(tool, platform, env, homeDir)) {
    if (p && exists(p)) return p;
  }
  return null;
}

/** Build the platform-native installation command for ollama, cloudflared, node, or wrangler. */
export async function installPlan(tool, deps = {}) {
  const platform = deps.platform || process.platform;
  const arch = deps.arch || process.arch;
  const homeDir = deps.homeDir || os.homedir();
  const env = deps.env || process.env;
  const run = deps.run || defaultRun;
  const hasCmd = async (cmd) => (await run(platform === "win32" ? "where.exe" : "which", [cmd])).ok;

  if (tool === "wrangler") {
    return {
      cmd: platform === "win32" ? "npm.cmd" : "npm",
      args: ["install", "-g", "wrangler"],
      description: "npm install -g wrangler",
    };
  }

  if (platform === "win32") {
    if (await hasCmd("winget")) {
      const ids = { ollama: "Ollama.Ollama", cloudflared: "Cloudflare.cloudflared", node: "OpenJS.NodeJS.LTS" };
      const id = ids[tool];
      return {
        cmd: "winget",
        args: ["install", "--id", id, "-e", "--accept-package-agreements", "--accept-source-agreements"],
        description: `winget install ${id}`,
      };
    }
    if (tool === "cloudflared") {
      const cfArch = arch === "arm64" ? "arm64" : "amd64";
      const local = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
      const dest = path.join(local, "VeriForge", "bin", "cloudflared.exe");
      const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-${cfArch}.exe`;
      return {
        cmd: "powershell",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `New-Item -ItemType Directory -Force -Path '${path.dirname(dest)}' | Out-Null; Invoke-WebRequest -UseBasicParsing -Uri '${url}' -OutFile '${dest}'`],
        description: `download cloudflared-windows-${cfArch}.exe to ${dest}`,
      };
    }
    return null;
  }
  if (platform === "darwin") {
    if (!(await hasCmd("brew"))) return null;
    return {
      cmd: "brew",
      args: ["install", tool],
      description: `brew install ${tool}`,
    };
  }
  if (platform === "linux") {
    if (tool === "ollama") {
      return {
        cmd: "sh",
        args: ["-c", "curl -fsSL https://ollama.com/install.sh | sh"],
        description: "official Ollama Linux installer",
      };
    }
    if (tool === "cloudflared") {
      if (await hasCmd("brew")) {
        return { cmd: "brew", args: ["install", "cloudflared"], description: "brew install cloudflared" };
      }
      const cfArch = arch === "arm64" ? "arm64" : "amd64";
      const dest = path.join(homeDir, ".local", "bin", "cloudflared");
      const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cfArch}`;
      return {
        cmd: "sh",
        args: ["-c", `mkdir -p "${path.dirname(dest)}" && curl -fsSL "${url}" -o "${dest}" && chmod +x "${dest}"`],
        description: `download cloudflared-linux-${cfArch} to ${dest}`,
      };
    }
  }
  return null;
}

/** Ensure a required tool is installed, installing it automatically if missing. */
export async function ensureTool(tool, deps = {}) {
  const log = deps.log || console.log;
  const existing = await findTool(tool, deps);
  if (existing) return { bin: existing, installed: false };

  if (deps.autoInstall === false) {
    throw new Error(`${tool} is not installed (and --no-install was passed). Install it from ${MANUAL_URLS[tool]}`);
  }

  const plan = await installPlan(tool, deps);
  if (!plan) {
    throw new Error(`${tool} is not installed and no supported package manager was found. Install it manually from ${MANUAL_URLS[tool]}`);
  }

  log(`Installing ${tool} (${plan.description})...`);
  const runStream = deps.runStream || defaultRunStream;
  await runStream(plan.cmd, plan.args);

  const after = await findTool(tool, deps);
  if (!after) {
    throw new Error(`${tool} installation finished, but the binary was not found on PATH. Restart your terminal or install from ${MANUAL_URLS[tool]}`);
  }
  return { bin: after, installed: true };
}

async function isOllamaReachable(baseUrl, fetchImpl) {
  try {
    const res = await fetchImpl(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Start `ollama serve` with the chosen context length if Ollama is not already listening. */
export async function ensureOllamaRunning(ollamaBin, deps = {}) {
  const baseUrl = (deps.baseUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  const ctx = deps.ctx || 32768;
  const fetchImpl = deps.fetchImpl || fetch;
  const spawn = deps.spawn || nodeSpawn;
  const sleep = deps.sleep || defaultSleep;
  const timeoutMs = deps.timeoutMs ?? 20_000;

  if (await isOllamaReachable(baseUrl, fetchImpl)) {
    return { started: false, process: null, baseUrl };
  }

  const host = new URL(baseUrl).host;
  const proc = spawn(ollamaBin, ["serve"], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, OLLAMA_CONTEXT_LENGTH: String(ctx), OLLAMA_HOST: host },
  });

  let exited = null;
  let errOutput = "";
  proc.stderr?.on("data", (d) => { errOutput = (errOutput + d.toString()).slice(-1000); });
  proc.on("error", (err) => { exited = err; });
  proc.on("close", (code) => { if (!exited) exited = new Error(`ollama serve exited with code ${code}: ${errOutput.trim()}`); });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited) throw exited;
    if (await isOllamaReachable(baseUrl, fetchImpl)) {
      return { started: true, process: proc, baseUrl };
    }
    await sleep(300);
  }

  try { proc.kill(); } catch { /* ignore */ }
  throw new Error(`Timed out waiting for Ollama to start at ${baseUrl}.`);
}

/** Pull the selected model into Ollama. */
export async function pullModel(ollamaBin, model, deps = {}) {
  const runStream = deps.runStream || defaultRunStream;
  await runStream(ollamaBin, ["pull", model]);
}

/** Extract the first https://*.trycloudflare.com URL from cloudflared output. */
export function extractTunnelUrl(text) {
  const match = String(text || "").match(TRYCLOUDFLARE_RE);
  return match ? match[0].toLowerCase() : null;
}

/** Start a Cloudflare quick tunnel to Ollama and resolve once its public URL appears. */
export function startTunnel(cloudflaredBin, deps = {}) {
  const localUrl = deps.localUrl || DEFAULT_OLLAMA_URL;
  const hostHeader = deps.hostHeader || "localhost:11434";
  const spawn = deps.spawn || nodeSpawn;
  const timeoutMs = deps.timeoutMs ?? 30_000;

  return new Promise((resolve, reject) => {
    const proc = spawn(cloudflaredBin, ["tunnel", "--url", localUrl, "--http-host-header", hostHeader], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let settled = false;
    let tail = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill(); } catch { /* ignore */ }
      reject(new Error(`Timed out waiting for cloudflared tunnel URL. Output: ${tail.trim()}`));
    }, timeoutMs);

    const onChunk = (chunk) => {
      if (settled) return;
      const text = chunk.toString();
      tail = (tail + text).slice(-2000);
      const url = extractTunnelUrl(tail);
      if (url) {
        settled = true;
        clearTimeout(timer);
        resolve({ url, process: proc });
      }
    };

    proc.stdout?.on("data", onChunk);
    proc.stderr?.on("data", onChunk);
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`cloudflared exited with code ${code} before publishing a URL. Output: ${tail.trim()}`));
    });
  });
}

/** Poll the public tunnel URL briefly so DNS/edge propagation completes before registration. */
export async function waitForTunnelReady(tunnelUrl, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || defaultSleep;
  const attempts = deps.attempts ?? 6;
  const delayMs = deps.delayMs ?? 1500;
  const base = tunnelUrl.replace(/\/+$/, "");

  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(`${base}/v1/models`, { signal: AbortSignal.timeout(4000) });
      if (res.ok) return true;
    } catch { /* DNS or edge still propagating */ }
    if (i < attempts - 1) await sleep(delayMs);
  }
  return false;
}

function buildAuthHeader({ token, password, user = "veriforge" }) {
  if (token) return `Bearer ${token}`;
  if (password) return `Basic ${btoa(`${user}:${password}`)}`;
  return "";
}

function normalizeWorkerUrl(workerUrl) {
  const raw = String(workerUrl || "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error("Missing Worker URL. Pass --worker https://your-worker.workers.dev or set VERIFORGE_WORKER_URL.");
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error(`Invalid Worker URL: ${raw}`); }
  const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error("Worker URL must use https:// (except localhost for local dev).");
  }
  return parsed.origin;
}

/** Register the live tunnel URL and selected model with the deployed Worker. */
export async function registerTunnel({ workerUrl, token, password, user, tunnelUrl, model, ctx, hardware, sandbox = false, fetchImpl = fetch }) {
  const origin = normalizeWorkerUrl(workerUrl);
  const auth = buildAuthHeader({ token, password, user });
  if (!auth) throw new Error("Missing authentication. Pass --token (TUNNEL_TOKEN) or --password (APP_PASSWORD).");

  const apiBase = `${tunnelUrl.replace(/\/+$/, "")}/v1`;
  const res = await fetchImpl(`${origin}/api/tunnel`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify({ url: apiBase, model, ctx, hardware, sandbox }),
  });
  let body = {};
  try { body = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    throw new Error(body?.error || `Worker rejected tunnel registration (HTTP ${res.status}).`);
  }
  return body;
}

/** Best-effort unregister on shutdown so the Worker does not route to a dead tunnel. */
export async function unregisterTunnel({ workerUrl, token, password, user, fetchImpl = fetch }) {
  const origin = normalizeWorkerUrl(workerUrl);
  const auth = buildAuthHeader({ token, password, user });
  if (!auth) return { ok: false };
  try {
    const res = await fetchImpl(`${origin}/api/tunnel`, {
      method: "DELETE",
      headers: { authorization: auth },
      signal: AbortSignal.timeout(5000),
    });
    return await res.json().catch(() => ({ ok: res.ok }));
  } catch {
    return { ok: false };
  }
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    workerUrl: env.VERIFORGE_WORKER_URL || "",
    token: env.VERIFORGE_TUNNEL_TOKEN || env.TUNNEL_TOKEN || "",
    password: env.VERIFORGE_APP_PASSWORD || env.APP_PASSWORD || "",
    user: env.VERIFORGE_APP_USER || env.APP_USER || "veriforge",
    model: env.VERIFORGE_MODEL || "",
    autoInstall: true,
    localOnly: false,
    chat: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--no-install") opts.autoInstall = false;
    else if (a === "--local-only") opts.localOnly = true;
    else if (a === "--chat") { opts.chat = true; opts.localOnly = true; }
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--worker" && argv[i + 1]) opts.workerUrl = argv[++i];
    else if (a === "--token" && argv[i + 1]) opts.token = argv[++i];
    else if (a === "--password" && argv[i + 1]) opts.password = argv[++i];
    else if (a === "--user" && argv[i + 1]) opts.user = argv[++i];
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else throw new Error(`Unknown or incomplete option: ${a}`);
  }
  return opts;
}

/** Full PC-side launch sequence: hardware -> tools -> Ollama + pull -> (optional tunnel + Worker registration). */
export async function launch(opts, deps = {}) {
  const log = deps.log || console.log;
  const fetchImpl = deps.fetchImpl || fetch;

  const hw = await detectHardware(deps);
  const selection = selectModelForHardware(hw, opts.model);
  log(`Hardware: ${hw.summary}`);
  log(`Selected model: ${selection.model} (context ${selection.ctx}, ${selection.reason})`);

  if (opts.dryRun) {
    return { dryRun: true, hw, selection, stop: async () => {} };
  }

  if (!opts.localOnly) {
    // Validate Worker credentials early so we don't pull gigabytes before noticing a missing URL/token.
    normalizeWorkerUrl(opts.workerUrl);
    if (!opts.token && !opts.password) {
      throw new Error("Missing authentication. Pass --token (TUNNEL_TOKEN) or --password (APP_PASSWORD), or use --local-only.");
    }
  }

  const ollama = await ensureTool("ollama", { ...deps, autoInstall: opts.autoInstall });
  log(`Starting Ollama and pulling ${selection.model}...`);
  const ollamaProc = await ensureOllamaRunning(ollama.bin, { ...deps, ctx: selection.ctx, fetchImpl });
  await pullModel(ollama.bin, selection.model, deps);

  if (opts.localOnly) {
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      if (ollamaProc.started) {
        try { ollamaProc.process?.kill?.(); } catch { /* ignore */ }
      }
    };
    return {
      dryRun: false,
      localOnly: true,
      ollamaBin: ollama.bin,
      localUrl: `${ollamaProc.baseUrl}/v1`,
      hw,
      selection,
      ollamaProc,
      stop,
    };
  }

  const cloudflared = await ensureTool("cloudflared", { ...deps, autoInstall: opts.autoInstall });
  const startBridge = deps.startBridge || startLocalBridge;
  const bridge = opts.sandbox === false
    ? null
    : await startBridge({ ollamaUrl: ollamaProc.baseUrl, token: opts.token || opts.password || "", port: deps.bridgePort ?? 0 });
  const tunnelTarget = bridge ? bridge.url : ollamaProc.baseUrl;

  log("Starting Cloudflare Tunnel...");
  const tunnel = await startTunnel(cloudflared.bin, { ...deps, localUrl: tunnelTarget });
  await waitForTunnelReady(tunnel.url, { ...deps, fetchImpl });

  log(`Registering ${tunnel.url}/v1 with ${opts.workerUrl}...`);
  const registered = await registerTunnel({
    workerUrl: opts.workerUrl,
    token: opts.token,
    password: opts.password,
    user: opts.user,
    tunnelUrl: tunnel.url,
    model: selection.model,
    ctx: selection.ctx,
    hardware: hw.summary,
    sandbox: Boolean(bridge),
    fetchImpl,
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await unregisterTunnel({
      workerUrl: opts.workerUrl,
      token: opts.token,
      password: opts.password,
      user: opts.user,
      fetchImpl,
    });
    try { tunnel.process?.kill?.(); } catch { /* ignore */ }
    if (bridge) {
      try { await bridge.close(); } catch { /* ignore */ }
    }
    if (ollamaProc.started) {
      try { ollamaProc.process?.kill?.(); } catch { /* ignore */ }
    }
  };

  return { dryRun: false, localOnly: false, sandbox: Boolean(bridge), ollamaBin: ollama.bin, hw, selection, tunnelUrl: tunnel.url, registered, ollamaProc, tunnel, bridge, stop };
}
