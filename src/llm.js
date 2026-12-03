// Model access.
//
// Default: Cloudflare Workers AI through the `AI` binding. Open-weight models, no API key, billed against your
// Cloudflare account's 10,000 free Neurons per day. The default chain uses the cheapest strong models in the catalog
// (about 10x cheaper than Qwen2.5-Coder 32B), so a run costs hundreds of Neurons, not thousands.
//
// When Workers AI runs out (or is busy) the client continues on any other provider you configured: your own
// machine through a Cloudflare Tunnel (`custom`, unlimited), Groq, Gemini or Hugging Face. Nothing is configured
// by default, so nothing changes unless you add a key.
import { AIMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { runBuiltinAgent } from "./builtin-agent.js";
import { CHARS_PER_TOKEN } from "./repo.js";

export { AIMessage, HumanMessage, SystemMessage, RunnableLambda };

export class LLMError extends Error {
  constructor(message, kind = "error", provider = "") {
    super(message);
    this.kind = kind;
    this.provider = provider;
  }
}

// Rates are Neurons per million tokens from Cloudflare's pricing page; contexts from each model's page.
// `thinking`: a reasoning model that must be told not to spend its output budget on hidden reasoning.
export const WORKERS_AI_MODELS = {
  "@cf/zai-org/glm-4.7-flash": { ctx: 131072, inNeurons: 5500, outNeurons: 36400, thinking: "kwargs" },
  "@cf/qwen/qwen3.8-27b": { ctx: 131072, inNeurons: 5500, outNeurons: 30475, thinking: "kwargs" },
  "@cf/qwen/qwen3-30b-a3b-fp8": { ctx: 32768, inNeurons: 4625, outNeurons: 30475, thinking: "no_think" },
  "@cf/google/gemma-4-26b-a4b-it": { ctx: 256000, inNeurons: 9091, outNeurons: 27273, thinking: "kwargs" },
  "@cf/meta/llama-4-scout-17b-16e-instruct": { ctx: 131072, inNeurons: 24545, outNeurons: 77273 },
  "@cf/qwen/qwen2.5-coder-32b-instruct": { ctx: 32768, inNeurons: 60000, outNeurons: 90909 },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { ctx: 24000, inNeurons: 26668, outNeurons: 204805 },
  "@cf/meta/llama-3.1-8b-instruct-fp8-fast": { ctx: 32000, inNeurons: 4119, outNeurons: 34868 },
};
const DEFAULT_WORKERS_AI_CHAIN = [
  "@cf/zai-org/glm-4.7-flash",
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/google/gemma-4-26b-a4b-it",
];
// Cheap enough that a bigger prompt is fine, but never larger than this many tokens per call (cost and latency).
const DEFAULT_PROMPT_CAP_TOKENS = 48000;
const ROLE_CONTEXT_CAP_TOKENS = {
  locator: 14000,
  architect: 24000,
  qa_author: 48000,
  ref_swe: 48000,
  repair: 24000,
};

export const WEBGPU_MODELS = [
  "Qwen2.5-Coder-1.5B-Instruct-q4f16_1-MLC",
  "Qwen2.5-Coder-3B-Instruct-q4f16_1-MLC",
  "Qwen2.5-Coder-7B-Instruct-q4f16_1-MLC",
  "Llama-3.2-3B-Instruct-q4f16_1-MLC",
];

export const PROVIDERS = {
  "workers-ai": { label: "Cloudflare Workers AI (open models, no key)", keyless: true },
  "browser-webgpu": {
    label: "In-Browser Open Model (WebGPU Qwen2.5-Coder, zero install)", keyless: true, browser: true,
    defaultModel: "Qwen2.5-Coder-1.5B-Instruct-q4f16_1-MLC", ctx: 32000, jsonMode: true,
  },
  "builtin-agent": {
    label: "Built-in Deterministic AI Agent (zero-LLM, zero setup)", keyless: true, builtin: true,
    defaultModel: "veriforge-builtin-ast-v1", ctx: 48000, jsonMode: true,
  },
  custom: {
    label: "My own server via Cloudflare Tunnel (Ollama / vLLM, unlimited)", keyless: true, custom: true,
    envKey: "CUSTOM_LLM_KEY", ctx: 32000, jsonMode: true,
  },
  groq: {
    label: "Groq (open Llama/Qwen, free key)", base: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile", envKey: "GROQ_API_KEY", keyUrl: "https://console.groq.com/keys",
    ctx: 10000, jsonMode: true, // free-tier tokens-per-minute is small; keep prompts compact
  },
  gemini: {
    label: "Google Gemini (free key, not open-source)", base: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-3.8-flash", envKey: "GEMINI_API_KEY", keyUrl: "https://aistudio.google.com/apikey",
    ctx: 120000, jsonMode: true,
  },
  huggingface: {
    label: "Hugging Face Inference Providers", base: "https://router.huggingface.co/v1",
    defaultModel: "Qwen/Qwen2.5-Coder-32B-Instruct", envKey: "HF_TOKEN", keyUrl: "https://huggingface.co/settings/tokens",
    ctx: 30000, jsonMode: false,
  },
};
// Tried in this order, after Workers AI, when the matching server-side secret is set.
const FALLBACK_ORDER = ["custom", "groq", "gemini", "huggingface"];

const TEMPERATURE = { locator: 0, architect: 0.2, qa_author: 0, ref_swe: 0, repair: 0, selftest: 0 };
const NOT_CHAT = /embed|whisper|tts|speech|transcribe|image|imagen|veo|live|audio|guard|moderation|rerank/i;
const RETRY_NEXT = new Set(["quota", "rate_limit", "capacity", "server", "network", "timeout", "model_not_found", "too_large", "bad_json", "auth"]);

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s, n = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Remove reasoning blocks some models emit before the answer. */
export function stripThinking(text) {
  let s = String(text ?? "");
  s = s.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "");
  if (/<think(?:ing)?>/i.test(s)) throw new Error("the model ran out of output budget while still reasoning (no answer was produced)");
  return s;
}

/** Parse the first balanced JSON object in a model reply (handles fences, prose, braces inside strings). */
export function extractJson(text) {
  let s = stripThinking(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  if (start === -1) throw new Error(s ? "no JSON object found in the reply" : "the model returned an empty reply");
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      const slice = s.slice(start, i + 1);
      let value;
      try {
        value = JSON.parse(slice);
      } catch (parseErr) {
        // Zero-token local cleanup for trailing commas emitted by smaller models before burning a retry call.
        const cleaned = slice.replace(/,\s*([}\]])/g, "$1");
        if (cleaned === slice) throw parseErr;
        value = JSON.parse(cleaned);
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSON object");
      return value;
    }
  }
  throw new Error("the reply was cut off before the JSON object was complete (output limit reached)");
}

export function pickModel(provider, available) {
  const chat = available.filter((m) => !NOT_CHAT.test(m));
  if (!chat.length) return null;
  const version = (m) => (m.match(/\d+/g) || []).slice(0, 3).map(Number).reduce((a, n, i) => a + n / 100 ** i, 0);
  if (provider === "gemini") {
    const flash = chat.filter((m) => /^gemini-[\d.]+-flash$/.test(m));
    if (flash.length) return flash.sort((a, b) => version(b) - version(a))[0];
    const loose = chat.filter((m) => m.includes("flash") && !m.includes("lite"));
    return loose.length ? loose.sort((a, b) => version(b) - version(a))[0] : chat[0];
  }
  if (provider === "groq") {
    for (const re of [/llama-3\.3-70b/i, /qwen.*(32b|coder)/i, /llama.*70b/i, /gpt-oss-120b/i]) {
      const hit = chat.find((m) => re.test(m));
      if (hit) return hit;
    }
  }
  if (provider === "custom") {
    for (const re of [/qwen.*coder/i, /deepseek.*coder/i, /codestral|starcoder|devstral/i, /qwen3/i, /llama3/i]) {
      const hit = chat.find((m) => re.test(m));
      if (hit) return hit;
    }
  }
  return chat[0];
}

/** Estimated cost in Neurons. Fractions are kept while accumulating (cheap calls cost well under 1 Neuron). */
export function estimateNeurons(model, inTokens, outTokens, round = true) {
  const info = WORKERS_AI_MODELS[model];
  if (!info) return null;
  const n = (inTokens / 1e6) * info.inNeurons + (outTokens / 1e6) * info.outNeurons;
  return round ? Math.round(n) : n;
}

/** Pull the answer text out of whichever shape Workers AI returned. Never uses reasoning text as the answer. */
function workersAiReply(out) {
  if (typeof out === "string") return { text: out };
  const choice = out?.choices?.[0];
  if (out?.response !== undefined && out?.response !== null) {
    return { text: typeof out.response === "string" ? out.response : JSON.stringify(out.response), usage: out.usage };
  }
  if (choice) {
    const content = choice.message?.content ?? choice.text;
    const text = Array.isArray(content) ? content.map((b) => b?.text ?? "").join("") : content ?? "";
    return { text: String(text), usage: out.usage, finish: choice.finish_reason };
  }
  if (out?.result?.response) return { text: String(out.result.response), usage: out.usage };
  throw new LLMError("Workers AI returned a reply in an unexpected shape.", "error", "workers-ai");
}

function mapWorkersAiError(err) {
  const msg = clean(err?.message ?? err, 400);
  if (/daily free allocation|4006/i.test(msg)) {
    return new LLMError(
      `The free Workers AI allowance (10,000 Neurons/day) is used up; it resets at 00:00 UTC. Add a fallback provider (see README) or upgrade to Workers Paid. (${msg})`,
      "quota", "workers-ai");
  }
  if (/additional propert|unexpected (field|property|param)|chat_template_kwargs|5006/i.test(msg)) return new LLMError(`Workers AI rejected a request option: ${msg}`, "bad_param", "workers-ai");
  if (/no such model|model.*not found|5007|5028|deprecated|retired|unknown model/i.test(msg)) return new LLMError(`Model not available: ${msg}`, "model_not_found", "workers-ai");
  if (/capacity|3040|overloaded|temporarily|busy/i.test(msg)) return new LLMError(`Workers AI is busy right now: ${msg}`, "capacity", "workers-ai");
  if (/timed out|timeout/i.test(msg)) return new LLMError("Workers AI did not answer in time. Try again.", "timeout", "workers-ai");
  if (/too long|context|maximum.*tokens|input.*exceed/i.test(msg)) return new LLMError(`The prompt is too large for this model: ${msg}`, "too_large", "workers-ai");
  return new LLMError(`Workers AI error: ${msg}`, "error", "workers-ai");
}

function mapHttpError(status, detail, name, model) {
  const d = detail ? ` Provider said: ${clean(detail)}` : "";
  if (status === 401 || status === 403) return new LLMError(`${name} rejected the API key (HTTP ${status}). Check it is the right key for this provider.${d}`, "auth");
  if (status === 404) return new LLMError(`${name} does not know model "${model}" (HTTP 404). Use "List models".${d}`, "model_not_found");
  if (status === 413) return new LLMError(`The request is too large for ${name} (HTTP 413).${d}`, "too_large");
  if (status === 429) return new LLMError(`${name} rate limit or free quota reached (HTTP 429). Wait a minute and retry.${d}`, "rate_limit");
  if (status === 400 || status === 422) return new LLMError(`${name} rejected the request (HTTP ${status}).${d}`, "bad_request");
  if (status === 530) return new LLMError(`${name} is offline or disconnected (HTTP 530 — Cloudflare Tunnel unreachable). Re-run veriforge-connect on your PC, or switch Provider to Cloudflare Workers AI.${d}`, "server");
  if (status === 524) {
    const err = new LLMError(`${name} timed out waiting for a reply (HTTP 524 — 100s Cloudflare edge timeout). Use a faster/smaller local model (e.g. qwen2.5-coder:7b or 3b) or switch Provider to Cloudflare Workers AI.${d}`, "timeout");
    err.noRetry = true;
    return err;
  }
  if (status >= 500) return new LLMError(`${name} had a server problem (HTTP ${status}). Try again shortly.${d}`, "server");
  return new LLMError(`${name} returned HTTP ${status}.${d}`, "error");
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** True when the provider is usable with what is configured (for the health page and fallback selection). */
export function providerConfigured(env, name) {
  const cfg = PROVIDERS[name];
  if (!cfg) return false;
  if (name === "workers-ai") return Boolean(env.AI);
  if (name === "builtin-agent") return true;
  if (name === "browser-webgpu") return false;
  if (name === "custom") return Boolean(env.CUSTOM_LLM_BASE_URL);
  return Boolean(env[cfg.envKey]);
}

/**
 * One provider. `opts`: {provider, model, apiKey, fetchImpl, sleep, usage}. `usage` may be shared between clients.
 * client.completeJson({role, system, user, maxTokens}) -> parsed object.
 */
export function createClient(env, opts = {}) {
  const provider = opts.provider || env.DEFAULT_PROVIDER || "workers-ai";
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new LLMError(`Unknown provider "${provider}".`, "config");
  const fetchImpl = opts.fetchImpl || fetch;
  const sleep = opts.sleep || sleepDefault;
  const timeoutMs = Number(env.LLM_TIMEOUT_MS || 150_000);
  const usage = opts.usage || { calls: 0, inTokens: 0, outTokens: 0, neurons: 0, retries: 0, cacheHits: 0 };

  let apiKey = "";
  let base = cfg.base;
  let chain;
  if (provider === "workers-ai") {
    if (!env.AI) {
      throw new LLMError('The Workers AI binding is missing. Add [ai] binding = "AI" to wrangler.toml, or pick another provider.', "config", provider);
    }
    const requested = (opts.model || env.AI_MODEL || "").trim();
    chain = requested ? [requested] : [...DEFAULT_WORKERS_AI_CHAIN];
  } else if (cfg.browser) {
    throw new LLMError("In-Browser WebGPU models run inside your browser tab (select it in the web UI or switch provider).", "config", provider);
  } else if (cfg.builtin) {
    chain = [(opts.model || "").trim() || cfg.defaultModel];
  } else if (cfg.custom) {
    base = String(env.CUSTOM_LLM_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!base) {
      throw new LLMError("No custom server configured. Set CUSTOM_LLM_BASE_URL (for example https://your-tunnel.trycloudflare.com/v1) as a Worker variable.", "config", provider);
    }
    if (!/^https:\/\//i.test(base)) throw new LLMError("CUSTOM_LLM_BASE_URL must start with https:// (use a Cloudflare Tunnel).", "config", provider);
    apiKey = String(env.CUSTOM_LLM_KEY || "").trim();
    chain = [(opts.model || env.CUSTOM_LLM_MODEL || "").trim() || "qwen2.5-coder:7b"];
  } else {
    apiKey = (opts.apiKey || env[cfg.envKey] || "").trim();
    if (!apiKey) {
      throw new LLMError(`No API key for ${cfg.label}. Paste one into the key field or set ${cfg.envKey} as a Worker secret. Free key: ${cfg.keyUrl}`, "auth", provider);
    }
    chain = [(opts.model || "").trim() || cfg.defaultModel];
  }
  const requestedExplicitly = Boolean((opts.model || "").trim() || (provider === "custom" && env.CUSTOM_LLM_MODEL));

  const capOverride = Number(env.CONTEXT_TOKENS || 0);
  const modelCtx = (m) => {
    if (provider === "workers-ai") return WORKERS_AI_MODELS[m]?.ctx || 24000;
    if (provider === "custom") return Number(env.CUSTOM_LLM_CTX || 0) || cfg.ctx;
    return cfg.ctx;
  };
  const client = {
    provider,
    label: cfg.label,
    notes: opts.notes || [],
    get model() { return chain[0]; },
    usage,
    /** Tokens of repository context to budget per call: the model's window, capped for cost and latency. */
    contextTokens() {
      if (capOverride) return capOverride;
      return Math.min(modelCtx(chain[0]), provider === "workers-ai" ? DEFAULT_PROMPT_CAP_TOKENS : Infinity);
    },
    contextTokensFor(role) {
      const base = this.contextTokens();
      const roleCap = ROLE_CONTEXT_CAP_TOKENS[role] || Infinity;
      return Math.min(base, roleCap);
    },
    rawContextTokens(model = chain[0]) { return capOverride || modelCtx(model); },
  };
  const state = { kwargsRejected: false };

  async function callWorkersAi(model, messages, maxTokens, temperature) {
    const info = WORKERS_AI_MODELS[model] || {};
    let msgs = messages;
    const params = { messages: msgs, max_tokens: maxTokens, temperature };
    if (info.thinking === "no_think") { // Qwen3: documented soft switch in the user turn
      msgs = messages.map((m, i) => (i === messages.length - 1 ? { ...m, content: `${m.content}\n/no_think` } : m));
      params.messages = msgs;
    }
    if (info.thinking && !state.kwargsRejected) params.chat_template_kwargs = { enable_thinking: false };
    let out;
    try {
      out = await withTimeout(env.AI.run(model, params), timeoutMs, () => new Error("timed out"));
    } catch (err) {
      const mapped = err instanceof LLMError ? err : mapWorkersAiError(err);
      if (mapped.kind === "bad_param" && params.chat_template_kwargs) { // this model does not take the option: remember and retry once
        state.kwargsRejected = true;
        return callWorkersAi(model, messages, maxTokens, temperature);
      }
      throw mapped;
    }
    const reply = workersAiReply(out);
    return { ...reply, messages: msgs };
  }

  async function readOpenAiReply(res, messages) {
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("text/event-stream") || !res.body?.getReader) {
      const j = await res.json();
      const content = j?.choices?.[0]?.message?.content;
      if (typeof content !== "string") throw new LLMError(`${cfg.label} returned no message content.`, "error", provider);
      return { text: content, usage: j.usage, messages };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let text = "";
    let streamUsage = null;
    while (true) {
      const { done, value } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: !done });
      const lines = buf.split(/\r?\n/);
      buf = done ? "" : (lines.pop() || "");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let chunk;
        try { chunk = JSON.parse(payload); } catch { continue; }
        if (chunk?.error) {
          throw new LLMError(`${cfg.label} stream error: ${clean(chunk.error?.message || chunk.error)}`, "server", provider);
        }
        const delta = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.message?.content ?? "";
        if (typeof delta === "string") text += delta;
        if (chunk?.usage) streamUsage = chunk.usage;
      }
      if (done) break;
    }
    if (!text) throw new LLMError(`${cfg.label} returned an empty stream.`, "error", provider);
    return { text, usage: streamUsage, messages };
  }

  async function callOpenAi(model, messages, maxTokens, temperature, jsonMode) {
    const body = { model, messages, temperature, max_tokens: maxTokens };
    // Stream local Cloudflare Tunnel responses so Ollama sends SSE chunks immediately and avoids 100s HTTP 524 timeouts.
    if (provider === "custom") body.stream = true;
    if (jsonMode) body.response_format = { type: "json_object" };
    const headers = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    let res;
    try {
      res = await withTimeout(
        fetchImpl(`${base}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body) }),
        timeoutMs,
        () => new LLMError(`${cfg.label} did not answer in time. Try again.`, "timeout", provider),
      );
    } catch (err) {
      if (err instanceof LLMError) throw err;
      throw new LLMError(`Could not reach ${cfg.label}: ${clean(err?.message)}`, "network", provider);
    }
    if (!res.ok) {
      let detail = "";
      try {
        const j = await res.json();
        const e = Array.isArray(j) ? j[0] : j;
        detail = e?.error?.message || e?.error || e?.message || JSON.stringify(e);
      } catch { /* body was not JSON */ }
      const err = mapHttpError(res.status, detail, cfg.label, model);
      err.provider = provider;
      throw err;
    }
    return withTimeout(
      readOpenAiReply(res, messages),
      timeoutMs,
      () => new LLMError(`${cfg.label} stream did not finish in time. Try again.`, "timeout", provider),
    );
  }

  function record(model, messages, result) {
    const inChars = messages.reduce((n, m) => n + m.content.length, 0);
    const inTok = result.usage?.prompt_tokens ?? Math.ceil(inChars / CHARS_PER_TOKEN);
    const outTok = result.usage?.completion_tokens ?? Math.ceil(result.text.length / CHARS_PER_TOKEN);
    usage.calls++;
    usage.inTokens += inTok;
    usage.outTokens += outTok;
    const n = estimateNeurons(model, inTok, outTok, false);
    if (n) usage.neurons += n;
  }

  client.listModels = async () => {
    if (provider === "workers-ai") return Object.keys(WORKERS_AI_MODELS);
    if (cfg.builtin) return [cfg.defaultModel];
    if (cfg.browser) return [...WEBGPU_MODELS];
    const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
    let res;
    try {
      res = await fetchImpl(`${base}/models`, { headers });
    } catch (err) {
      throw new LLMError(`Could not reach ${cfg.label}: ${clean(err?.message)}`, "network", provider);
    }
    if (!res.ok) throw mapHttpError(res.status, "", cfg.label, "");
    const j = await res.json();
    const items = Array.isArray(j) ? j : j.data || [];
    return [...new Set(items.map((m) => String(m.id || m.name || m).replace(/^models\//, "")))].sort();
  };

  /** Make sure the model exists for this key; replace a stale default with a working one (never a typed one). */
  let resolved = provider === "workers-ai" || Boolean(cfg.builtin);
  client.resolveModel = async () => {
    if (resolved) return chain[0];
    resolved = true;
    let available;
    try {
      available = await client.listModels();
    } catch (err) {
      if (["auth", "network", "timeout"].includes(err.kind)) throw err;
      return chain[0];
    }
    if (!available.length || available.includes(chain[0])) return chain[0];
    const isCustomDefault = provider === "custom" && chain[0] === "qwen2.5-coder:7b";
    if (requestedExplicitly && !isCustomDefault) {
      throw new LLMError(`Model "${chain[0]}" is not available here. Models you can use: ${available.filter((m) => !NOT_CHAT.test(m)).slice(0, 15).join(", ")}`, "model_not_found", provider);
    }
    if (provider === "huggingface") return chain[0];
    const chosen = pickModel(provider, available);
    if (chosen) {
      if (isCustomDefault && chosen !== chain[0]) {
        client.notes.push(`Used installed local model "${chosen}" ("${chain[0]}" was not pulled on this PC).`);
      }
      chain = [chosen];
    } else if (requestedExplicitly) {
      throw new LLMError(`Model "${chain[0]}" is not available here.`, "model_not_found", provider);
    }
    return chain[0];
  };

  const responseCache = new Map();
  client.completeJson = async ({ role, system, user, maxTokens = 4096, cache = role === "locator" }) => {
    await client.resolveModel();
    const temperature = TEMPERATURE[role] ?? 0;
    const sys = `${system}\nRespond with a single JSON object and nothing else.`;
    const cacheKey = cache && temperature === 0 ? `${provider}:${chain[0]}:${role}:${sys}\0${user}` : "";
    if (cacheKey && responseCache.has(cacheKey)) {
      usage.cacheHits = (usage.cacheHits || 0) + 1;
      return JSON.parse(responseCache.get(cacheKey));
    }
    if (cfg.builtin) {
      const parsed = await runBuiltinAgent({ role, system: sys, user, maxTokens });
      const text = JSON.stringify(parsed);
      record(chain[0], [{ content: sys }, { content: user }], { text });
      if (cacheKey) {
        if (responseCache.size >= 32) responseCache.delete(responseCache.keys().next().value);
        responseCache.set(cacheKey, text);
      }
      return parsed;
    }
    const promptTokens = Math.ceil((sys.length + user.length) / CHARS_PER_TOKEN);
    let lastBad = "";
    let jsonMode = Boolean(cfg.jsonMode);
    let lastError = null;
    for (let m = 0; m < chain.length; m++) {
      const model = chain[m];
      if (promptTokens + maxTokens > client.rawContextTokens(model) * 1.02) {
        client.notes.push(`Skipped ${model}: this prompt does not fit its ${client.rawContextTokens(model).toLocaleString("en-US")}-token window.`);
        continue;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const lcMessages = [
          new SystemMessage(sys),
          new HumanMessage(lastBad ? `${user}\n\nYour previous reply was not usable (${lastBad}). Reply again with ONLY the JSON object, as short as possible.` : user),
        ];
        const messages = lcMessages.map((msg) => ({
          role: msg instanceof SystemMessage ? "system" : msg instanceof AIMessage ? "assistant" : "user",
          content: String(msg.content),
        }));
        let result;
        try {
          result = provider === "workers-ai"
            ? await callWorkersAi(model, messages, maxTokens, temperature)
            : await callOpenAi(model, messages, maxTokens, temperature, jsonMode);
        } catch (err) {
          lastError = err;
          if (err.kind === "bad_request" && jsonMode && /response_format|json/i.test(err.message)) { jsonMode = false; attempt--; continue; }
          if (!err.noRetry && ["capacity", "rate_limit", "server", "timeout"].includes(err.kind) && attempt < 1) {
            usage.retries++;
            await sleep(1500);
            continue;
          }
          if (["model_not_found", "capacity", "server", "timeout", "too_large"].includes(err.kind) && m < chain.length - 1) break; // next model
          throw err;
        }
        record(model, messages, result);
        try {
          const parsed = extractJson(result.text);
          if (cacheKey) {
            if (responseCache.size >= 32) responseCache.delete(responseCache.keys().next().value);
            responseCache.set(cacheKey, JSON.stringify(parsed));
          }
          return parsed;
        } catch (err) {
          lastBad = clean(err.message, 120);
          lastError = new LLMError(`The model did not return valid JSON (${lastBad}). Try a stronger model.`, "bad_json", provider);
          usage.retries++;
        }
      }
    }
    throw lastError || new LLMError("No model in the chain could take this prompt.", "too_large", provider);
  };

  /** Wrap this client as a LangChain RunnableLambda agent step for structured JSON subtasks. */
  client.asLangChainAgent = (role, defaultSystem) =>
    RunnableLambda.from(async ({ system = defaultSystem, user, maxTokens = 4096, cache }) =>
      client.completeJson({ role, system, user, maxTokens, cache }),
    );

  return client;
}

/**
 * The client the app uses. With the default provider (Workers AI) it quietly continues on every other configured
 * provider when Workers AI is out of quota or unavailable; an explicit choice of another provider never falls back.
 */
export function createResilientClient(env, opts = {}) {
  const usage = { calls: 0, inTokens: 0, outTokens: 0, neurons: 0, retries: 0, cacheHits: 0 };
  const notes = [];
  const shared = { ...opts, usage, notes };
  const allowBuiltin = Boolean(opts.builtinFallback || env.BUILTIN_AGENT_FALLBACK === "1");
  let primary;
  try {
    primary = createClient(env, shared);
  } catch (err) {
    if (allowBuiltin && (opts.provider === undefined || opts.provider === "workers-ai" || opts.provider === "custom") && err instanceof LLMError && ["config", "auth", "network", "server", "timeout"].includes(err.kind)) {
      notes.push(`Used Built-in Deterministic AI Agent because ${err.message}`);
      return createClient(env, { provider: "builtin-agent", sleep: opts.sleep, usage, notes });
    }
    throw err;
  }
  if (primary.provider !== "workers-ai") {
    if (!allowBuiltin || PROVIDERS[primary.provider]?.builtin) return primary;
    const builtin = createClient(env, { provider: "builtin-agent", sleep: opts.sleep, usage, notes });
    const allExplicit = [primary, builtin];
    let activeExplicit = primary;
    const explicitWrapper = {
      provider: primary.provider,
      label: primary.label,
      notes,
      usage,
      get model() { return activeExplicit.model; },
      get activeProvider() { return activeExplicit.provider; },
      contextTokens: () => primary.contextTokens(),
      contextTokensFor: (role) => primary.contextTokensFor(role),
      listModels: () => primary.listModels(),
      resolveModel: () => primary.resolveModel(),
      asLangChainAgent(role, defaultSystem) {
        return RunnableLambda.from(async ({ system = defaultSystem, user, maxTokens = 4096, cache }) =>
          explicitWrapper.completeJson({ role, system, user, maxTokens, cache }),
        );
      },
      async completeJson(args) {
        try {
          return await activeExplicit.completeJson(args);
        } catch (err) {
          if (activeExplicit === builtin || !(err instanceof LLMError) || !RETRY_NEXT.has(err.kind)) throw err;
          notes.push(`Continued on ${builtin.label} because ${primary.label} failed (${err.message}).`);
          activeExplicit = builtin;
          return builtin.completeJson(args);
        }
      },
    };
    return explicitWrapper;
  }

  const fallbackOrder = allowBuiltin ? [...FALLBACK_ORDER, "builtin-agent"] : FALLBACK_ORDER;
  const fallbacks = [];
  for (const name of fallbackOrder) {
    if (!providerConfigured(env, name)) continue;
    try { fallbacks.push(createClient(env, { provider: name, fetchImpl: opts.fetchImpl, sleep: opts.sleep, usage, notes })); } catch { /* misconfigured: skip */ }
  }
  if (!fallbacks.length) return primary;

  const all = [primary, ...fallbacks];
  let active = primary;
  const wrapper = {
    provider: "workers-ai",
    label: primary.label,
    notes,
    usage,
    get model() { return active.model; },
    get activeProvider() { return active.provider; },
    contextTokens: () => primary.contextTokens(),
    contextTokensFor: (role) => primary.contextTokensFor(role),
    listModels: () => primary.listModels(),
    resolveModel: () => primary.resolveModel(),
    asLangChainAgent(role, defaultSystem) {
      return RunnableLambda.from(async ({ system = defaultSystem, user, maxTokens = 4096, cache }) =>
        wrapper.completeJson({ role, system, user, maxTokens, cache }),
      );
    },
    async completeJson(args) {
      let firstError = null;
      for (const c of all) {
        try {
          const out = await c.completeJson(args);
          if (c !== active) {
            notes.push(`Continued on ${c.label} (${c.model}) because ${active.label} could not answer.`);
            active = c;
          }
          return out;
        } catch (err) {
          if (!(err instanceof LLMError) || !RETRY_NEXT.has(err.kind)) throw err;
          firstError = firstError || err;
          if (c === all[all.length - 1]) break;
        }
      }
      throw firstError;
    },
  };
  return wrapper;
}

export async function selfTest(env, opts) {
  const started = Date.now();
  const out = { ok: false, message: "", model: opts?.model || "", ms: 0, reply: null };
  try {
    const client = createResilientClient(env, opts);
    const reply = await client.completeJson({
      role: "selftest", system: "You are a calculator.",
      user: 'What is 17 + 25? Return exactly {"answer": <number>}.', maxTokens: 200,
    });
    out.model = client.model;
    out.provider = client.activeProvider || client.provider;
    out.reply = reply;
    out.ok = String(reply.answer).trim() === "42";
    out.message = out.ok ? "Works: the model answered correctly with valid JSON." : "The model answered, but incorrectly. Pick a stronger model.";
    if (client.notes.length) out.message += " " + client.notes.join(" ");
    out.usage = client.usage;
  } catch (err) {
    out.message = err.message;
    out.kind = err.kind;
  }
  out.ms = Date.now() - started;
  return out;
}
