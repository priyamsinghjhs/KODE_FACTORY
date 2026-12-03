import assert from "node:assert/strict";
import { test } from "node:test";
import { LLMError, createClient, createResilientClient, estimateNeurons, extractJson, pickModel, providerConfigured, selfTest } from "../src/llm.js";
import { fakeAi, noSleep } from "./helpers.js";

const ask = (client, extra = {}) => client.completeJson({ role: "architect", system: "design one realistic task", user: "u", ...extra });

// ---------------------------------------------------------------- extractJson
test("extractJson: fences, prose, braces inside strings, nested objects", () => {
  assert.deepEqual(extractJson('```json\n{"a": 1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Sure! Here you go: {"a": {"b": [1, 2]}} hope it helps'), { a: { b: [1, 2] } });
  assert.deepEqual(extractJson('{"code": "if (x) { return \\"}\\"; }"}'), { code: 'if (x) { return "}"; }' });
});
test("extractJson: truncated output says the output limit was hit", () => {
  assert.throws(() => extractJson('{"files": {"a.py": "def f():\\n    return 1'), /cut off/);
  assert.throws(() => extractJson("no json here"), /no JSON object/);
  assert.throws(() => extractJson("[1,2]"), /no JSON object|expected a JSON object/);
});

// ---------------------------------------------------------------- workers ai
test("workers-ai: defaults to the cheap open models, sends an explicit max_tokens and caps the prompt budget", async () => {
  const ai = fakeAi({ architect: () => ({ ok: 1 }) });
  const client = createClient({ AI: ai }, { sleep: noSleep });
  assert.deepEqual(await ask(client, { maxTokens: 1800 }), { ok: 1 });
  assert.equal(ai.calls[0].params.max_tokens, 1800);
  assert.equal(ai.calls[0].model, "@cf/zai-org/glm-4.7-flash");
  assert.equal(client.contextTokens(), 48000); // 131k window, capped for cost and latency
  assert.ok(client.usage.calls === 1 && client.usage.neurons > 0);
});

test("workers-ai: reasoning is switched off (chat_template_kwargs for GLM, /no_think for Qwen3)", async () => {
  const ai = fakeAi({ architect: () => ({ ok: 1 }) });
  await ask(createClient({ AI: ai }, { sleep: noSleep }));
  assert.deepEqual(ai.calls[0].params.chat_template_kwargs, { enable_thinking: false });
  const ai2 = fakeAi({ architect: () => ({ ok: 1 }) });
  await ask(createClient({ AI: ai2, AI_MODEL: "@cf/qwen/qwen3-30b-a3b-fp8" }, { sleep: noSleep }));
  assert.match(ai2.calls[0].params.messages.at(-1).content, /\/no_think$/);
  const ai3 = fakeAi({ architect: () => ({ ok: 1 }) });
  await ask(createClient({ AI: ai3, AI_MODEL: "@cf/meta/llama-4-scout-17b-16e-instruct" }, { sleep: noSleep }));
  assert.equal(ai3.calls[0].params.chat_template_kwargs, undefined); // non-reasoning models get no extra options
});

test("workers-ai: if a model rejects chat_template_kwargs it is retried without and remembered", async () => {
  const ai = fakeAi({ architect: (n, m) => (n === 1 ? new Error("5006: must NOT have additional properties: chat_template_kwargs") : { ok: "fine" }) });
  const client = createClient({ AI: ai }, { sleep: noSleep });
  assert.deepEqual(await ask(client), { ok: "fine" });
  assert.equal(ai.calls.length, 2);
  assert.equal(ai.calls[1].params.chat_template_kwargs, undefined);
  await ask(client);
  assert.equal(ai.calls.at(-1).params.chat_template_kwargs, undefined);
});

test("workers-ai: OpenAI-shaped replies, <think> blocks and empty answers are handled", async () => {
  const shaped = (content) => ({ choices: [{ message: { content, reasoning_content: "secret thoughts {\"x\":1}" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  const mk = (replies) => {
    const ai = { calls: [], async run(model, params) { ai.calls.push({ model, params }); return replies.shift(); } };
    return ai;
  };
  const ai = mk([shaped('<think>hmm {"no": 1}</think>\n{"ok": "after-think"}')]);
  assert.deepEqual(await ask(createClient({ AI: ai }, { sleep: noSleep })), { ok: "after-think" });
  // never uses reasoning_content as the answer; an empty answer is retried
  const ai2 = mk([shaped(""), shaped('{"ok": 2}')]);
  assert.deepEqual(await ask(createClient({ AI: ai2 }, { sleep: noSleep })), { ok: 2 });
  assert.match(ai2.calls[1].params.messages[1].content, /empty reply/);
  // thinking that never finished (budget exhausted) is retried, and may fall through to the next model
  const ai3 = mk([shaped("<think>still going..."), shaped('{"ok": 3}')]);
  assert.deepEqual(await ask(createClient({ AI: ai3 }, { sleep: noSleep })), { ok: 3 });
});

test("workers-ai: missing binding is a clear config error", () => {
  assert.throws(() => createClient({}, {}), (e) => e.kind === "config" && /binding = "AI"/.test(e.message));
});

test("workers-ai: bad JSON is retried with a hint, then succeeds", async () => {
  const ai = fakeAi({ architect: (n) => (n === 1 ? '{"title": "cut off' : { ok: true }) });
  const client = createClient({ AI: ai }, { sleep: noSleep });
  assert.deepEqual(await ask(client), { ok: true });
  assert.equal(ai.calls.length, 2);
  assert.match(ai.calls[1].params.messages[1].content, /previous reply was not usable/);
});

test("workers-ai: busy errors are retried once, then the next model is tried", async () => {
  const sleeps = [];
  const ai = fakeAi({ architect: (n) => (n < 3 ? new Error("3040: Capacity temporarily exceeded, please try again.") : { ok: 1 }) });
  const client = createClient({ AI: ai }, { sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
  assert.deepEqual(await ask(client), { ok: 1 });
  assert.deepEqual(sleeps, [1500]);
  assert.deepEqual(ai.calls.map((c) => c.model), ["@cf/zai-org/glm-4.7-flash", "@cf/zai-org/glm-4.7-flash", "@cf/qwen/qwen3-30b-a3b-fp8"]);
});

test("workers-ai: exhausted free allowance explains what to do", async () => {
  const ai = fakeAi({ architect: () => new Error("4006: you have used up your daily free allocation of 10,000 neurons, please upgrade") });
  const client = createClient({ AI: ai }, { sleep: noSleep });
  await assert.rejects(ask(client), (e) => e.kind === "quota" && /Workers Paid|Gemini/.test(e.message));
});

test("workers-ai: a missing model falls through to the next model in the chain", async () => {
  const ai = fakeAi({ architect: (n, _m, model) => (model.includes("glm") ? new Error("5007: No such model") : { ok: "fallback" }) });
  const client = createClient({ AI: ai }, { sleep: noSleep });
  assert.deepEqual(await ask(client), { ok: "fallback" });
  assert.deepEqual(ai.calls.map((c) => c.model), ["@cf/zai-org/glm-4.7-flash", "@cf/qwen/qwen3-30b-a3b-fp8"]);
});

test("workers-ai: unusable JSON from one model is retried on the next (cheap models make that affordable)", async () => {
  const ai = fakeAi({ architect: (n, _m, model) => (model.includes("glm") ? "no json at all" : { ok: "second-model" }) });
  assert.deepEqual(await ask(createClient({ AI: ai }, { sleep: noSleep })), { ok: "second-model" });
  assert.equal(ai.calls.filter((c) => c.model.includes("glm")).length, 2);
});

test("workers-ai: a model whose window cannot fit the prompt is skipped, not called", async () => {
  const ai = fakeAi({ architect: (n, _m, model) => (model.includes("glm") ? new Error("5007: No such model") : { ok: 1 }) });
  const client = createClient({ AI: ai }, { sleep: noSleep });
  const huge = "x".repeat(150_000); // ~47k tokens: fits GLM (131k) and Gemma (256k) but not Qwen3 (32k)
  assert.deepEqual(await client.completeJson({ role: "architect", system: "design one realistic task", user: huge, maxTokens: 1000 }), { ok: 1 });
  assert.deepEqual(ai.calls.map((c) => c.model), ["@cf/zai-org/glm-4.7-flash", "@cf/google/gemma-4-26b-a4b-it"]);
  assert.match(client.notes.join(" "), /Skipped @cf\/qwen\/qwen3-30b-a3b-fp8/);
});

test("workers-ai: a pinned model (AI_MODEL) is used alone and sets the context budget", async () => {
  const ai = fakeAi({ architect: () => ({ ok: 1 }) });
  const client = createClient({ AI: ai, AI_MODEL: "@cf/qwen/qwen3-30b-a3b-fp8" }, {});
  await ask(client);
  assert.equal(ai.calls[0].model, "@cf/qwen/qwen3-30b-a3b-fp8");
  assert.equal(client.contextTokens(), 32768);
  assert.equal(createClient({ AI: ai, CONTEXT_TOKENS: "50000" }, {}).contextTokens(), 50000);
});

test("workers-ai: JSON that is never valid ends in a bad_json error", async () => {
  const ai = fakeAi({ architect: () => "I cannot do that" });
  await assert.rejects(ask(createClient({ AI: ai }, { sleep: noSleep })), (e) => e.kind === "bad_json");
});

test("neuron estimate matches the published rates", () => {
  assert.equal(estimateNeurons("@cf/qwen/qwen2.5-coder-32b-instruct", 1_000_000, 0), 60000);
  assert.equal(estimateNeurons("unknown", 1, 1), null);
});

// ---------------------------------------------------------------- openai-compatible
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const route = routes.find((r) => url.includes(r.match));
    if (!route) throw new Error(`unrouted ${url}`);
    const out = typeof route.reply === "function" ? route.reply(calls.filter((c) => c.url.includes(route.match)).length, calls.at(-1)) : route.reply;
    return new Response(JSON.stringify(out.body), { status: out.status || 200, headers: { "content-type": "application/json" } });
  };
  impl.calls = calls;
  return impl;
}
const chat = (text) => ({ body: { choices: [{ message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });

test("gemini: sends the key, JSON mode, base URL and parses the reply", async () => {
  const f = fakeFetch([{ match: "/models", reply: { body: { data: [{ id: "models/gemini-3.8-flash" }] } } }, { match: "/chat/completions", reply: chat('{"ok": true}') }]);
  const client = createClient({}, { provider: "gemini", apiKey: "k123", fetchImpl: f, model: "" });
  assert.deepEqual(await ask(client), { ok: true });
  const call = f.calls.find((c) => c.url.includes("/chat/completions"));
  assert.equal(call.url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  assert.equal(call.init.headers.authorization, "Bearer k123");
  assert.deepEqual(call.body.response_format, { type: "json_object" });
  assert.equal(call.body.model, "gemini-3.8-flash");
});

test("gemini: a stale default model is replaced by the newest flash the key can use", async () => {
  const f = fakeFetch([
    { match: "/models", reply: { body: { data: [{ id: "models/gemini-2.5-flash" }, { id: "models/gemini-3.6-flash" }, { id: "models/gemini-3.6-flash-lite" }, { id: "models/text-embedding-9" }] } } },
    { match: "/chat/completions", reply: chat('{"ok": 1}') },
  ]);
  const client = createClient({}, { provider: "gemini", apiKey: "k", fetchImpl: f });
  await ask(client);
  assert.equal(f.calls.find((c) => c.url.includes("/chat/completions")).body.model, "gemini-3.6-flash");
});

test("a model typed by the user that the key cannot use is reported with alternatives", async () => {
  const f = fakeFetch([{ match: "/models", reply: { body: { data: [{ id: "gemini-3.8-flash" }] } } }]);
  const client = createClient({}, { provider: "gemini", apiKey: "k", model: "my-typo", fetchImpl: f });
  await assert.rejects(ask(client), (e) => e.kind === "model_not_found" && /gemini-3\.8-flash/.test(e.message));
});

test("hosted providers: errors are translated with advice", async () => {
  const cases = { 401: "auth", 429: "rate_limit", 413: "too_large", 500: "server" };
  for (const [status, kind] of Object.entries(cases)) {
    const f = fakeFetch([{ match: "/models", reply: { status: 404, body: {} } }, { match: "/chat/completions", reply: { status: Number(status), body: { error: { message: "detail here" } } } }]);
    const client = createClient({}, { provider: "groq", apiKey: "k", fetchImpl: f, sleep: noSleep });
    await assert.rejects(ask(client), (e) => e.kind === kind && /detail here/.test(e.message), status);
  }
});

test("hosted providers: retries without JSON mode when the model rejects response_format", async () => {
  const f = fakeFetch([
    { match: "/models", reply: { status: 404, body: {} } },
    { match: "/chat/completions", reply: (n) => (n === 1 ? { status: 400, body: { error: { message: "response_format not supported" } } } : chat('{"a": 1}')) },
  ]);
  const client = createClient({}, { provider: "groq", apiKey: "k", fetchImpl: f, sleep: noSleep });
  assert.deepEqual(await ask(client), { a: 1 });
  const bodies = f.calls.filter((c) => c.url.includes("/chat/")).map((c) => "response_format" in c.body);
  assert.deepEqual(bodies, [true, false]);
});

test("hosted providers: no key gives a message naming the secret and where to get one", () => {
  assert.throws(() => createClient({}, { provider: "groq" }), (e) => e.kind === "auth" && /GROQ_API_KEY/.test(e.message) && /console\.groq\.com/.test(e.message));
  assert.throws(() => createClient({}, { provider: "nope" }), /Unknown provider/);
});

test("pickModel prefers the right families and skips non-chat models", () => {
  assert.equal(pickModel("groq", ["whisper-large-v3", "llama-3.1-8b-instant", "llama-3.3-70b-versatile"]), "llama-3.3-70b-versatile");
  assert.equal(pickModel("gemini", ["gemini-3.8-flash-tts", "gemini-3.8-flash", "gemini-3.6-flash"]), "gemini-3.8-flash");
  assert.equal(pickModel("groq", ["whisper-large-v3"]), null);
});

test("selfTest reports success, wrong answers and failures without throwing", async () => {
  assert.equal((await selfTest({ AI: fakeAi() }, {})).ok, true);
  const wrong = await selfTest({ AI: fakeAi({ selftest: () => ({ answer: 7 }) }) }, {});
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /incorrectly/);
  assert.match((await selfTest({}, {})).message, /binding/);
});

// ---------------------------------------------------------------- fallback across providers
test("resilient: when Workers AI is out of quota it continues on a configured provider and says so", async () => {
  const ai = fakeAi({ architect: () => new Error("4006: you have used up your daily free allocation of 10,000 neurons") });
  const f = fakeFetch([{ match: "/models", reply: { status: 404, body: {} } }, { match: "/chat/completions", reply: chat('{"ok": "from-groq"}') }]);
  const client = createResilientClient({ AI: ai, GROQ_API_KEY: "gk" }, { fetchImpl: f, sleep: noSleep });
  assert.deepEqual(await ask(client), { ok: "from-groq" });
  assert.equal(client.activeProvider, "groq");
  assert.match(client.notes.join(" "), /Continued on Groq/);
  assert.equal(f.calls.find((c) => c.url.includes("/chat/")).url, "https://api.groq.com/openai/v1/chat/completions");
});

test("resilient: no fallback keys configured means the quota error is reported as is", async () => {
  const ai = fakeAi({ architect: () => new Error("4006: you have used up your daily free allocation of 10,000 neurons") });
  await assert.rejects(ask(createResilientClient({ AI: ai }, { sleep: noSleep })), (e) => e.kind === "quota");
});

test("resilient: an explicit non-default provider never falls back to Workers AI", async () => {
  const ai = fakeAi();
  const f = fakeFetch([{ match: "/models", reply: { status: 404, body: {} } }, { match: "/chat/completions", reply: { status: 401, body: { error: { message: "bad key" } } } }]);
  await assert.rejects(ask(createResilientClient({ AI: ai }, { provider: "groq", apiKey: "k", fetchImpl: f, sleep: noSleep })), (e) => e.kind === "auth");
  assert.equal(ai.calls.length, 0);
});

test("resilient: non-recoverable errors (bad request, invalid config) are not masked by fallbacks", async () => {
  const ai = fakeAi({ architect: () => new Error("some unexpected failure") });
  const f = fakeFetch([{ match: "/chat/completions", reply: chat('{"ok": 1}') }]);
  await assert.rejects(ask(createResilientClient({ AI: ai, GROQ_API_KEY: "gk" }, { fetchImpl: f, sleep: noSleep })), /unexpected failure/);
  assert.equal(f.calls.length, 0);
});

test("resilient: a fallback whose window is too small for the prompt is skipped", async () => {
  const ai = fakeAi({ architect: () => new Error("4006: you have used up your daily free allocation") });
  const f = fakeFetch([{ match: "/models", reply: { status: 404, body: {} } }, { match: "/chat/completions", reply: chat('{"ok": 1}') }]);
  const client = createResilientClient({ AI: ai, GROQ_API_KEY: "gk" }, { fetchImpl: f, sleep: noSleep });
  await assert.rejects(client.completeJson({ role: "architect", system: "design one realistic task", user: "x".repeat(60_000), maxTokens: 1000 }), (e) => e.kind === "quota");
  assert.equal(f.calls.filter((c) => c.url.includes("/chat/")).length, 0);
});

// ---------------------------------------------------------------- custom server (Ollama via Cloudflare Tunnel)
test("custom: talks to the configured https server, with no key and Ollama's default model", async () => {
  const f = fakeFetch([{ match: "/models", reply: { body: { data: [{ id: "qwen2.5-coder:7b" }] } } }, { match: "/chat/completions", reply: chat('{"ok": "local"}') }]);
  const env = { CUSTOM_LLM_BASE_URL: "https://my-tunnel.trycloudflare.com/v1/" };
  const client = createClient(env, { provider: "custom", fetchImpl: f });
  assert.deepEqual(await ask(client), { ok: "local" });
  const call = f.calls.find((c) => c.url.includes("/chat/"));
  assert.equal(call.url, "https://my-tunnel.trycloudflare.com/v1/chat/completions");
  assert.equal(call.init.headers.authorization, undefined);
  assert.equal(call.body.model, "qwen2.5-coder:7b");
});

test("custom: refuses to start without https or without a configured URL (no request-supplied URLs, no SSRF)", () => {
  assert.throws(() => createClient({}, { provider: "custom" }), /CUSTOM_LLM_BASE_URL/);
  assert.throws(() => createClient({ CUSTOM_LLM_BASE_URL: "http://192.168.1.5:11434/v1" }, { provider: "custom" }), /https/);
  assert.equal(providerConfigured({ CUSTOM_LLM_BASE_URL: "https://x.test/v1" }, "custom"), true);
  assert.equal(providerConfigured({}, "custom"), false);
});

test("custom is the first fallback when configured (unlimited beats rate-limited free tiers)", async () => {
  const ai = fakeAi({ architect: () => new Error("4006: you have used up your daily free allocation") });
  const f = fakeFetch([{ match: "/models", reply: { body: { data: [{ id: "qwen2.5-coder:7b" }] } } }, { match: "/chat/completions", reply: chat('{"ok": "local"}') }]);
  const client = createResilientClient({ AI: ai, GROQ_API_KEY: "gk", CUSTOM_LLM_BASE_URL: "https://t.trycloudflare.com/v1" }, { fetchImpl: f, sleep: noSleep });
  assert.deepEqual(await ask(client), { ok: "local" });
  assert.equal(client.activeProvider, "custom");
});

test("llm: trailing-comma JSON repair, role context caps, prompt cache, and LangChain runnable agent", async () => {
  assert.deepEqual(extractJson('{"a": [1, 2,], "b": {"c": 3,},}'), { a: [1, 2], b: { c: 3 } });

  const ai = fakeAi({ locator: () => ({ files: ["a.py"] }) });
  const client = createClient({ AI: ai }, { sleep: noSleep });
  assert.equal(client.contextTokensFor("locator"), 14000);
  assert.equal(client.contextTokensFor("ref_swe"), 48000);

  const agent = client.asLangChainAgent("locator", "You pick which source files.");
  const r1 = await agent.invoke({ user: "find a.py", cache: true });
  const r2 = await agent.invoke({ user: "find a.py", cache: true });
  assert.deepEqual(r1, { files: ["a.py"] });
  assert.deepEqual(r2, { files: ["a.py"] });
  assert.equal(ai.calls.length, 1);
  assert.equal(client.usage.cacheHits, 1);
});

test("custom: streams SSE replies to prevent Cloudflare 100s HTTP 524 timeouts and handles 524 cleanly", async () => {
  const sseCalls = [];
  const sseFetch = async (url, init = {}) => {
    sseCalls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (url.includes("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder:3b" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const stream = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"{\\"ok\\":"}}]}\n\n'));
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" \\"streamed\\"}"}}],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n'));
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  };
  const c1 = createClient({ CUSTOM_LLM_BASE_URL: "https://my-tunnel.trycloudflare.com/v1" }, { provider: "custom", fetchImpl: sseFetch, sleep: noSleep });
  assert.deepEqual(await ask(c1), { ok: "streamed" });
  const chatCall = sseCalls.find((c) => c.url.includes("/chat/completions"));
  assert.equal(chatCall.body.stream, true);
  assert.equal(c1.usage.inTokens, 12);
  assert.equal(c1.usage.outTokens, 4);

  let attempts = 0;
  const timeoutFetch = async (url) => {
    if (url.includes("/models")) return new Response("{}", { status: 404 });
    attempts++;
    return new Response("Origin timed out", { status: 524 });
  };
  const c2 = createClient({ CUSTOM_LLM_BASE_URL: "https://my-tunnel.trycloudflare.com/v1" }, { provider: "custom", fetchImpl: timeoutFetch, sleep: noSleep });
  await assert.rejects(ask(c2), (e) => e.kind === "timeout" && /HTTP 524/.test(e.message));
  assert.equal(attempts, 1); // does not hang another 100s retrying a 524
});
