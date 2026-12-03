#!/usr/bin/env node
// Runnable CLI entry point for VeriForge's PC-side local LLM launcher.
// Can run standalone (--local-only / --chat) or expose the local model to your deployed Worker via Cloudflare Tunnel.
import { spawn } from "node:child_process";
import readline from "node:readline/promises";
import { launch, parseArgs } from "../src/launcher.js";

const USAGE = `VeriForge Local LLM Launcher

Detects your hardware, installs Ollama (and cloudflared when connecting to a
Worker) if missing, pulls a suitable coding model, and starts it locally.

Usage:
  veriforge-local.cmd [options]        (Windows)
  ./veriforge-local.sh [options]       (macOS / Linux)
  npm run local -- [options]

Modes:
  Local only:
    veriforge-local.cmd --local-only   Start Ollama + pull model on 127.0.0.1:11434
    veriforge-local.cmd --chat         Start Ollama + pull model + open interactive chat

  Connect to deployed Cloudflare Worker:
    veriforge-local.cmd --worker https://veriforge.<subd>.workers.dev --token <TUNNEL_TOKEN>

Options:
  --worker <url>      Deployed Worker URL (or set VERIFORGE_WORKER_URL)
  --token <token>     Worker TUNNEL_TOKEN secret (or set TUNNEL_TOKEN)
  --password <pass>   Alternative to --token: Worker APP_PASSWORD
  --user <name>       Basic-auth username with --password (default: veriforge)
  --model <name>      Override auto-selected Ollama model (e.g. qwen2.5-coder:14b)
  --local-only        Run Ollama locally without starting cloudflared or registering
  --chat              Run locally and start an interactive \`ollama run\` session
  --no-install        Fail instead of installing missing ollama/cloudflared
  --dry-run           Print detected hardware and chosen model, then exit
  -h, --help          Show this help message
`;

async function promptMissing(opts) {
  if (!process.stdin.isTTY || opts.dryRun || opts.localOnly) return opts;
  if (opts.workerUrl && (opts.token || opts.password)) return opts;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (!opts.workerUrl) {
      opts.workerUrl = (await rl.question("Deployed Worker URL (leave blank to run locally only): ")).trim();
      if (!opts.workerUrl) {
        opts.localOnly = true;
        return opts;
      }
    }
    if (!opts.token && !opts.password) {
      opts.token = (await rl.question("Worker TUNNEL_TOKEN (or leave blank to enter APP_PASSWORD): ")).trim();
      if (!opts.token) {
        opts.password = (await rl.question("Worker APP_PASSWORD: ")).trim();
      }
    }
  } finally {
    rl.close();
  }
  return opts;
}

function runInteractiveChat(ollamaBin, model) {
  return new Promise((resolve, reject) => {
    const child = spawn(ollamaBin, ["run", model], { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 0));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  await promptMissing(opts);
  const session = await launch(opts);
  if (session.dryRun) return;

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}; stopping...`);
    await session.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  if (session.localOnly) {
    console.log("");
    console.log(`Ready! ${session.selection.model} is available locally at ${session.localUrl}`);
    if (opts.chat) {
      const code = await runInteractiveChat(session.ollamaBin, session.selection.model);
      await session.stop();
      process.exit(code);
    }
    if (session.ollamaProc.started) {
      console.log(`Run \`ollama run ${session.selection.model}\` in another terminal, or press Ctrl+C to stop Ollama.`);
      await new Promise(() => {}); // keep alive while managing the spawned ollama serve process
    } else {
      console.log(`Run \`ollama run ${session.selection.model}\` to chat with the model.`);
    }
    return;
  }

  console.log("");
  console.log(`Ready! VeriForge (${opts.workerUrl}) is now connected to ${session.selection.model}.`);
  console.log("Press Ctrl+C to stop the tunnel and unregister it.");

  session.tunnel.process?.on?.("close", async (code) => {
    if (shuttingDown) return;
    console.error(`\ncloudflared exited unexpectedly (code ${code}); unregistering tunnel...`);
    await session.stop();
    process.exit(code || 1);
  });
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
