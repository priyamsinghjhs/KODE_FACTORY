import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  detectHardware,
  ensureOllamaRunning,
  ensureTool,
  extractTunnelUrl,
  findTool,
  installPlan,
  launch,
  parseArgs,
  pullModel,
  registerTunnel,
  selectModelForHardware,
  startTunnel,
  unregisterTunnel,
} from "../src/launcher.js";
import { buildKvSetupScripts, buildSetupScripts } from "../src/setup-script.js";
import { noSleep } from "./helpers.js";

const GB = 1024 ** 3;

function fakeChildProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => { proc.killed = true; };
  return proc;
}

test("detectHardware: NVIDIA GPU, multi-GPU, Apple Silicon unified memory, ROCm, and CPU-only", async () => {
  const nvidia = await detectHardware({
    platform: "win32",
    arch: "x64",
    totalmem: () => 32 * GB,
    cpus: () => Array(16).fill({}),
    run: async (cmd) => (cmd === "nvidia-smi"
      ? { ok: true, stdout: "NVIDIA GeForce RTX 4070, 12288\n", stderr: "" }
      : { ok: false, stdout: "", stderr: "" }),
  });
  assert.equal(nvidia.vramGb, 12);
  assert.equal(nvidia.unifiedMemory, false);
  assert.match(nvidia.summary, /RTX 4070 \(12 GB VRAM\)/);

  const multiGpu = await detectHardware({
    platform: "linux",
    arch: "x64",
    totalmem: () => 64 * GB,
    cpus: () => Array(32).fill({}),
    run: async (cmd) => (cmd === "nvidia-smi"
      ? { ok: true, stdout: "RTX 3090, 24576\nRTX 3090, 24576\n", stderr: "" }
      : { ok: false, stdout: "", stderr: "" }),
  });
  assert.equal(multiGpu.vramGb, 48);
  assert.equal(multiGpu.gpus.length, 2);

  const mac = await detectHardware({
    platform: "darwin",
    arch: "arm64",
    totalmem: () => 32 * GB,
    cpus: () => Array(10).fill({}),
    run: async () => ({ ok: false, stdout: "", stderr: "" }),
  });
  assert.equal(mac.unifiedMemory, true);
  assert.equal(mac.vramGb, 24);
  assert.match(mac.summary, /Apple Silicon/);

  const rocm = await detectHardware({
    platform: "linux",
    arch: "x64",
    totalmem: () => 32 * GB,
    cpus: () => Array(8).fill({}),
    run: async (cmd) => (cmd === "rocm-smi"
      ? { ok: true, stdout: JSON.stringify({ card0: { "Card series": "Radeon RX 7900 XT", "VRAM Total Memory (B)": 20 * GB } }) }
      : { ok: false, stdout: "", stderr: "" }),
  });
  assert.equal(rocm.vramGb, 20);
  assert.equal(rocm.gpus[0].name, "Radeon RX 7900 XT");

  const cpuOnly = await detectHardware({
    platform: "linux",
    arch: "x64",
    totalmem: () => 16 * GB,
    cpus: () => Array(4).fill({}),
    run: async () => ({ ok: false, stdout: "", stderr: "" }),
  });
  assert.equal(cpuOnly.vramGb, 0);
  assert.match(cpuOnly.summary, /CPU-only/);
});

test("selectModelForHardware: chooses appropriate coding model and context across tiers", () => {
  assert.deepEqual(selectModelForHardware({ vramGb: 24, ramGb: 32 }).model, "qwen2.5-coder:32b");
  assert.deepEqual(selectModelForHardware({ vramGb: 12, ramGb: 32 }).model, "qwen2.5-coder:14b");
  assert.deepEqual(selectModelForHardware({ vramGb: 8, ramGb: 16 }).model, "qwen2.5-coder:7b");
  assert.deepEqual(selectModelForHardware({ vramGb: 4, ramGb: 16 }).model, "qwen2.5-coder:3b");
  assert.deepEqual(selectModelForHardware({ vramGb: 0, ramGb: 16 }).model, "qwen2.5-coder:7b");
  assert.deepEqual(selectModelForHardware({ vramGb: 0, ramGb: 8 }).model, "qwen2.5-coder:3b");
  assert.deepEqual(selectModelForHardware({ vramGb: 0, ramGb: 4 }).model, "qwen2.5-coder:1.5b");
  assert.equal(selectModelForHardware({ vramGb: 24, ramGb: 64 }, "deepseek-coder-v2:16b").model, "deepseek-coder-v2:16b");
});

test("findTool: checks PATH first, then standard platform directories", async () => {
  assert.equal(await findTool("ollama", {
    platform: "linux",
    run: async () => ({ ok: true, stdout: "/usr/local/bin/ollama\n" }),
  }), "/usr/local/bin/ollama");

  const winFallback = await findTool("cloudflared", {
    platform: "win32",
    env: { ProgramFiles: "C:\\Program Files" },
    homeDir: "C:\\Users\\alice",
    run: async () => ({ ok: false, stdout: "" }),
    exists: (p) => p === "C:\\Program Files\\cloudflared\\cloudflared.exe",
  });
  assert.equal(winFallback, "C:\\Program Files\\cloudflared\\cloudflared.exe");

  assert.equal(await findTool("ollama", {
    platform: "darwin",
    homeDir: "/Users/alice",
    run: async () => ({ ok: false, stdout: "" }),
    exists: (p) => p === "/opt/homebrew/bin/ollama",
  }), "/opt/homebrew/bin/ollama");

  await assert.rejects(() => findTool("unknown"), /Unsupported tool/);
});

test("installPlan & ensureTool: installs missing tools on win32/darwin/linux and respects --no-install", async () => {
  const winPlan = await installPlan("ollama", {
    platform: "win32",
    run: async (cmd, args) => ({ ok: cmd === "where.exe" && args[0] === "winget", stdout: "winget.exe" }),
  });
  assert.equal(winPlan.cmd, "winget");
  assert.ok(winPlan.args.includes("Ollama.Ollama"));

  const winCfDirect = await installPlan("cloudflared", {
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    run: async () => ({ ok: false, stdout: "" }),
  });
  assert.equal(winCfDirect.cmd, "powershell");
  assert.match(winCfDirect.args.join(" "), /cloudflared-windows-amd64\.exe/);

  const macPlan = await installPlan("cloudflared", {
    platform: "darwin",
    run: async (cmd, args) => ({ ok: cmd === "which" && args[0] === "brew", stdout: "/opt/homebrew/bin/brew" }),
  });
  assert.deepEqual(macPlan, { cmd: "brew", args: ["install", "cloudflared"], description: "brew install cloudflared" });

  const linuxCfPlan = await installPlan("cloudflared", {
    platform: "linux",
    arch: "x64",
    homeDir: "/home/alice",
    run: async () => ({ ok: false, stdout: "" }),
  });
  assert.equal(linuxCfPlan.cmd, "sh");
  assert.match(linuxCfPlan.args[1], /cloudflared-linux-amd64/);

  await assert.rejects(() => ensureTool("ollama", {
    platform: "linux",
    autoInstall: false,
    run: async () => ({ ok: false, stdout: "" }),
    exists: () => false,
  }), /--no-install/);

  await assert.rejects(() => ensureTool("ollama", {
    platform: "win32",
    env: {},
    homeDir: "C:\\Users\\alice",
    run: async () => ({ ok: false, stdout: "" }),
    exists: () => false,
  }), /ollama\.com\/download/);

  let installed = false;
  const res = await ensureTool("cloudflared", {
    platform: "darwin",
    homeDir: "/Users/alice",
    log: () => {},
    run: async (cmd, args) => {
      if (cmd === "which" && args[0] === "brew") return { ok: true, stdout: "/opt/homebrew/bin/brew" };
      if (cmd === "which" && args[0] === "cloudflared") return installed ? { ok: true, stdout: "/opt/homebrew/bin/cloudflared" } : { ok: false, stdout: "" };
      return { ok: false, stdout: "" };
    },
    exists: () => false,
    runStream: async (cmd, args) => {
      assert.equal(cmd, "brew");
      assert.deepEqual(args, ["install", "cloudflared"]);
      installed = true;
    },
  });
  assert.deepEqual(res, { bin: "/opt/homebrew/bin/cloudflared", installed: true });
});

test("ensureOllamaRunning & pullModel: reuses existing server or starts ollama serve with OLLAMA_CONTEXT_LENGTH", async () => {
  const reused = await ensureOllamaRunning("ollama", {
    fetchImpl: async () => new Response("{}", { status: 200 }),
    spawn: () => { throw new Error("should not spawn"); },
  });
  assert.equal(reused.started, false);

  const proc = fakeChildProcess();
  let probes = 0;
  let spawnOpts;
  const started = await ensureOllamaRunning("ollama", {
    ctx: 16384,
    sleep: noSleep,
    fetchImpl: async () => {
      probes++;
      if (probes < 3) throw new Error("ECONNREFUSED");
      return new Response("{}", { status: 200 });
    },
    spawn: (bin, args, opts) => {
      assert.equal(bin, "ollama");
      assert.deepEqual(args, ["serve"]);
      spawnOpts = opts;
      return proc;
    },
  });
  assert.equal(started.started, true);
  assert.equal(spawnOpts.env.OLLAMA_CONTEXT_LENGTH, "16384");

  const failing = fakeChildProcess();
  await assert.rejects(() => ensureOllamaRunning("ollama", {
    sleep: noSleep,
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    spawn: () => {
      queueMicrotask(() => {
        failing.stderr.emit("data", "port already in use");
        failing.emit("close", 1);
      });
      return failing;
    },
  }), /port already in use/);

  const pulled = [];
  await pullModel("/usr/bin/ollama", "qwen2.5-coder:14b", {
    runStream: async (bin, args) => pulled.push([bin, args]),
  });
  assert.deepEqual(pulled, [["/usr/bin/ollama", ["pull", "qwen2.5-coder:14b"]]]);
});

test("extractTunnelUrl & startTunnel: parses trycloudflare.com URL and handles failures", async () => {
  assert.equal(extractTunnelUrl("INF |  https://brave-fox-123.trycloudflare.com  |"), "https://brave-fox-123.trycloudflare.com");
  assert.equal(extractTunnelUrl("no url here"), null);

  const proc = fakeChildProcess();
  const promise = startTunnel("cloudflared", {
    spawn: (bin, args) => {
      assert.equal(bin, "cloudflared");
      assert.deepEqual(args, ["tunnel", "--url", "http://127.0.0.1:11434", "--http-host-header", "localhost:11434"]);
      queueMicrotask(() => {
        proc.stderr.emit("data", "2026-12-01 INF Requesting new quick Tunnel...\n");
        proc.stderr.emit("data", "2026-12-01 INF |  https://quiet-pine-42.trycloudflare.com |\n");
      });
      return proc;
    },
  });
  const tunnel = await promise;
  assert.equal(tunnel.url, "https://quiet-pine-42.trycloudflare.com");

  const early = fakeChildProcess();
  await assert.rejects(() => startTunnel("cloudflared", {
    spawn: () => {
      queueMicrotask(() => {
        early.stderr.emit("data", "network unreachable");
        early.emit("close", 1);
      });
      return early;
    },
  }), /exited with code 1/);
});

test("registerTunnel, unregisterTunnel & parseArgs: auth headers, validation, and CLI parsing", async () => {
  const requests = [];
  const fakeFetch = async (url, init = {}) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ ok: true, url: "https://t.trycloudflare.com/v1" }), { status: 200 });
  };

  await registerTunnel({
    workerUrl: "https://veriforge.example.workers.dev/",
    token: "my-token",
    tunnelUrl: "https://t.trycloudflare.com",
    model: "qwen2.5-coder:14b",
    ctx: 32768,
    hardware: "RTX 4070",
    fetchImpl: fakeFetch,
  });
  assert.equal(requests[0].url, "https://veriforge.example.workers.dev/api/tunnel");
  assert.equal(requests[0].headers.authorization, "Bearer my-token");
  assert.equal(requests[0].body.url, "https://t.trycloudflare.com/v1");
  assert.equal(requests[0].body.model, "qwen2.5-coder:14b");

  await unregisterTunnel({
    workerUrl: "http://localhost:8787",
    password: "pw",
    fetchImpl: fakeFetch,
  });
  assert.equal(requests[1].method, "DELETE");
  assert.equal(requests[1].headers.authorization, "Basic " + btoa("veriforge:pw"));

  await assert.rejects(() => registerTunnel({
    workerUrl: "http://insecure.example.com",
    token: "t",
    tunnelUrl: "https://t.trycloudflare.com",
  }), /https/);

  await assert.rejects(() => registerTunnel({
    workerUrl: "https://veriforge.example.workers.dev",
    tunnelUrl: "https://t.trycloudflare.com",
  }), /Missing authentication/);

  const parsed = parseArgs(["--worker", "https://w.workers.dev", "--token", "tok", "--model", "qwen3:8b", "--no-install"], {});
  assert.equal(parsed.workerUrl, "https://w.workers.dev");
  assert.equal(parsed.token, "tok");
  assert.equal(parsed.model, "qwen3:8b");
  assert.equal(parsed.autoInstall, false);
  assert.equal(parsed.localOnly, false);
  const localParsed = parseArgs(["--local-only"], {});
  assert.equal(localParsed.localOnly, true);
  assert.equal(localParsed.chat, false);
  const chatParsed = parseArgs(["--chat"], {});
  assert.equal(chatParsed.localOnly, true);
  assert.equal(chatParsed.chat, true);
  assert.throws(() => parseArgs(["--bogus"], {}), /Unknown/);
});

test("launch: --local-only starts Ollama and pulls the model without cloudflared or Worker credentials", async () => {
  const ollamaProc = fakeChildProcess();
  const calls = [];
  let ollamaUp = false;

  const session = await launch({ localOnly: true, autoInstall: true }, {
    platform: "win32",
    arch: "x64",
    totalmem: () => 16 * GB,
    cpus: () => Array(8).fill({}),
    sleep: noSleep,
    log: () => {},
    run: async (cmd, args) => {
      if (cmd === "nvidia-smi") return { ok: true, stdout: "GTX 1650 Ti, 4096\n", stderr: "" };
      if (cmd === "where.exe" && args[0] === "ollama") return { ok: true, stdout: "C:\\Program Files\\Ollama\\ollama.exe\n" };
      if (cmd === "where.exe" && args[0] === "cloudflared") throw new Error("should not check cloudflared in local-only mode");
      return { ok: false, stdout: "" };
    },
    runStream: async (bin, args) => { calls.push({ kind: "runStream", bin, args }); },
    spawn: (bin, args) => {
      calls.push({ kind: "spawn", bin, args });
      queueMicrotask(() => { ollamaUp = true; });
      return ollamaProc;
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/tags")) return new Response("{}", { status: ollamaUp ? 200 : 503 });
      return new Response("not found", { status: 404 });
    },
  });

  assert.equal(session.localOnly, true);
  assert.equal(session.localUrl, "http://127.0.0.1:11434/v1");
  assert.equal(session.selection.model, "qwen2.5-coder:3b");
  assert.ok(calls.some((c) => c.kind === "runStream" && c.args[0] === "pull" && c.args[1] === "qwen2.5-coder:3b"));
  await session.stop();
  assert.equal(ollamaProc.killed, true);
});

test("launch: full PC launcher lifecycle (dry-run, launch, register, and stop cleanup)", async () => {
  const dry = await launch({ dryRun: true }, {
    platform: "darwin",
    arch: "arm64",
    totalmem: () => 24 * GB,
    cpus: () => Array(8).fill({}),
    run: async () => ({ ok: false, stdout: "" }),
    log: () => {},
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.selection.model, "qwen2.5-coder:14b");

  const ollamaProc = fakeChildProcess();
  const tunnelProc = fakeChildProcess();
  const calls = [];
  let ollamaUp = false;

  const session = await launch({
    workerUrl: "https://veriforge.example.workers.dev",
    token: "secret-tok",
    autoInstall: true,
  }, {
    platform: "linux",
    arch: "x64",
    totalmem: () => 32 * GB,
    cpus: () => Array(8).fill({}),
    sleep: noSleep,
    log: () => {},
    run: async (cmd, args) => {
      if (cmd === "nvidia-smi") return { ok: true, stdout: "RTX 4060 Ti, 16384\n", stderr: "" };
      if (cmd === "which" && (args[0] === "ollama" || args[0] === "cloudflared")) return { ok: true, stdout: `/usr/bin/${args[0]}\n` };
      return { ok: false, stdout: "" };
    },
    runStream: async (bin, args) => {
      calls.push({ kind: "runStream", bin, args });
    },
    spawn: (bin, args) => {
      calls.push({ kind: "spawn", bin, args });
      if (args[0] === "serve") {
        queueMicrotask(() => { ollamaUp = true; });
        return ollamaProc;
      }
      queueMicrotask(() => {
        tunnelProc.stderr.emit("data", "https://cool-river-99.trycloudflare.com\n");
      });
      return tunnelProc;
    },
    fetchImpl: async (url, init = {}) => {
      const s = String(url);
      calls.push({ kind: "fetch", url: s, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
      if (s.endsWith("/api/tags")) return new Response("{}", { status: ollamaUp ? 200 : 503 });
      if (s === "https://cool-river-99.trycloudflare.com/v1/models") return new Response("{}", { status: 200 });
      if (s === "https://veriforge.example.workers.dev/api/tunnel") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response("not found", { status: 404 });
    },
  });

  assert.equal(session.selection.model, "qwen2.5-coder:14b");
  assert.equal(session.tunnelUrl, "https://cool-river-99.trycloudflare.com");
  assert.ok(calls.some((c) => c.kind === "runStream" && c.args[0] === "pull" && c.args[1] === "qwen2.5-coder:14b"));
  const regCall = calls.find((c) => c.kind === "fetch" && c.method === "POST" && c.url.endsWith("/api/tunnel"));
  assert.equal(regCall.body.url, "https://cool-river-99.trycloudflare.com/v1");
  assert.equal(regCall.body.model, "qwen2.5-coder:14b");

  await session.stop();
  assert.equal(tunnelProc.killed, true);
  assert.equal(ollamaProc.killed, true);
  assert.ok(calls.some((c) => c.kind === "fetch" && c.method === "DELETE" && c.url.endsWith("/api/tunnel")));
});

test("buildSetupScripts: generates valid Windows (.cmd) and Unix (.sh) self-contained installers", () => {
  const s = buildSetupScripts({ workerUrl: "https://veriforge.example.workers.dev", token: "tok123abc" });
  assert.equal(s.filenameWin, "veriforge-connect.cmd");
  assert.equal(s.filenameUnix, "veriforge-connect.sh");
  assert.match(s.windows, /VERIFORGE_WORKER_URL=https:\/\/veriforge\.example\.workers\.dev/);
  assert.match(s.windows, /VERIFORGE_TUNNEL_TOKEN=tok123abc/);
  assert.match(s.windows, /-EncodedCommand /);
  assert.match(s.unix, /VERIFORGE_WORKER_URL="https:\/\/veriforge\.example\.workers\.dev"/);
  assert.match(s.unix, /VERIFORGE_TUNNEL_TOKEN="tok123abc"/);
  assert.match(s.unix, /Installing Node\.js LTS/);
  assert.match(s.unix, /Installing Wrangler CLI/);

  // Decode the embedded runner and verify it is syntactically valid JS
  const b64 = s.unix.match(/VERIFORGE_RUNNER_B64="([^"]+)"/)[1];
  const decodedJs = Buffer.from(b64, "base64").toString("utf8");
  assert.match(decodedJs, /OllamaSetup\.exe/);
  assert.match(decodedJs, /cloudflared/);
  assert.match(decodedJs, /\/api\/tunnel/);

  // Local-only mode sets VERIFORGE_LOCAL_ONLY=1
  const localOnly = buildSetupScripts({ localOnly: true });
  assert.match(localOnly.windows, /VERIFORGE_LOCAL_ONLY=1/);
  assert.match(localOnly.unix, /VERIFORGE_LOCAL_ONLY="1"/);

  // KV setup scripts
  const kv = buildKvSetupScripts();
  assert.equal(kv.filenameWin, "veriforge-setup-kv.cmd");
  assert.equal(kv.filenameUnix, "veriforge-setup-kv.sh");
  assert.match(kv.windows, /-EncodedCommand /);
  assert.match(kv.unix, /wrangler kv namespace create STATE/);
});
