import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.js";
import { REPO, SOLUTION, SPEC, TESTS, buildZip, fakeAi } from "./helpers.js";

const baseEnv = (extra = {}) => ({ AI: fakeAi(), ...extra });
const ctxFor = () => { const pending = []; return { pending, waitUntil: (p) => pending.push(p) }; };
const call = async (env, request) => { const ctx = ctxFor(); const res = await worker.fetch(request, env, ctx); return { res, ctx }; };
const events = async (res) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l));

function fakeKv() {
  const store = new Map();
  return {
    store,
    async get(key, type) {
      const val = store.get(key) ?? null;
      if (val === null) return null;
      return type === "json" ? JSON.parse(val) : val;
    },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}

async function generateRequest({ feature = "Add a clamp helper to calc", file = "default", repoUrl = "", consent = true, provider = "workers-ai", headers = {} } = {}) {
  const form = new FormData();
  form.append("feature", feature);
  form.append("provider", provider);
  if (repoUrl) form.append("repoUrl", repoUrl);
  if (consent) form.append("consent", "1");
  if (file !== null) form.append("file", new Blob([file === "default" ? await buildZip(REPO) : file], { type: "application/zip" }), "repo.zip");
  return new Request("https://x.test/api/generate", { method: "POST", body: form, headers });
}

test("worker: serves the page with a nonce-based CSP and no inline event handlers or styles", async () => {
  const { res } = await call(baseEnv(), new Request("https://x.test/"));
  assert.equal(res.status, 200);
  const html = await res.text();
  const csp = res.headers.get("content-security-policy");
  const nonce = csp.match(/script-src 'nonce-([^']+)'/)[1];
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.match(csp, /default-src 'none'/);
  assert.ok(!/\son(click|load|error)=/i.test(html) && !/\sstyle="/.test(html));
  assert.match(html, /Cloudflare Workers AI/);
  assert.ok(!html.includes("innerHTML"), "UI must never use innerHTML");
});

test("worker: the page script is valid JavaScript", async () => {
  const { res } = await call(baseEnv(), new Request("https://x.test/"));
  const html = await res.text();
  const script = html.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script)); // parse only; never executed
});

test("worker: password protection (Basic auth) covers the page and every API", async () => {
  const env = baseEnv({ APP_PASSWORD: "s3cret" });
  for (const path of ["/", "/api/health"]) {
    const { res } = await call(env, new Request("https://x.test" + path));
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /Basic/);
  }
  const good = "Basic " + btoa("veriforge:s3cret");
  assert.equal((await call(env, new Request("https://x.test/api/health", { headers: { authorization: good } }))).res.status, 200);
  const bad = "Basic " + btoa("veriforge:wrong");
  assert.equal((await call(env, new Request("https://x.test/api/health", { headers: { authorization: bad } }))).res.status, 401);
  const unauth = await call(env, await generateRequest());
  assert.equal(unauth.res.status, 401);
  assert.equal(env.AI.calls.length, 0, "no model call without auth");
});

test("worker: health reports booleans only, never secrets", async () => {
  const { res } = await call(baseEnv({ GEMINI_API_KEY: "super-secret", GITHUB_TOKEN: "ghp_secret" }), new Request("https://x.test/api/health"));
  const body = await res.json();
  assert.equal(body.providers.gemini, true);
  assert.equal(body.providers["workers-ai"], true);
  assert.equal(body.github_token_on_server, true);
  assert.ok(!JSON.stringify(body).includes("secret"));
});

test("worker: /api/generate streams progress then a result for a ZIP upload", async () => {
  const env = baseEnv();
  const { res, ctx } = await call(env, await generateRequest());
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /ndjson/);
  const evs = await events(res);
  await Promise.all(ctx.pending);
  assert.equal(evs[0].type, "progress");
  const result = evs.at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.result.audit.status, "STATIC_CHECKS_PASSED");
  assert.match(result.result.reference_patch, /^\+def clamp/m);
  assert.ok(evs.filter((e) => e.type === "progress").length >= 8);
});

test("worker: input validation returns 400/413 JSON before any model call", async () => {
  const env = baseEnv();
  const cases = [
    [await generateRequest({ feature: "  " }), 400, /Describe the feature/],
    [await generateRequest({ consent: false }), 400, /consent/i],
    [await generateRequest({ file: null }), 400, /either a ZIP/],
    [await generateRequest({ repoUrl: "https://github.com/a/b" }), 400, /either a ZIP/],
    [await generateRequest({ feature: "x".repeat(4001) }), 400, /too long/],
    [await generateRequest({ provider: "nope" }), 400, /Unknown provider/],
  ];
  for (const [req, status, re] of cases) {
    const { res } = await call(env, req);
    const body = await res.json();
    assert.equal(res.status, status, body.error);
    assert.match(body.error, re);
  }
  const big = await generateRequest();
  const { res } = await call(baseEnv({ MAX_ZIP_MB: "0.00001" }), big);
  assert.equal(res.status, 413);
  assert.equal(env.AI.calls.length, 0);
});

test("worker: a corrupt ZIP is reported as an error event, not a crash", async () => {
  const { res } = await call(baseEnv(), await generateRequest({ file: new Uint8Array(200) }));
  const evs = await events(res);
  assert.equal(evs.at(-1).type, "error");
  assert.match(evs.at(-1).message, /valid ZIP/);
});

test("worker: a missing AI binding fails fast with the fix, before opening the repository", async () => {
  const { res } = await call({}, await generateRequest());
  const evs = await events(res);
  assert.deepEqual(evs.map((e) => e.type), ["progress", "error"]);
  assert.equal(evs[0].message, "Preparing the model");
  assert.match(evs.at(-1).message, /binding = "AI"/);
});

test("worker: a model failure mid-run surfaces as a readable error event", async () => {
  const env = baseEnv({ AI: fakeAi({ architect: () => new Error("4006: you have used up your daily free allocation of 10,000 neurons") }) });
  const { res } = await call(env, await generateRequest());
  const evs = await events(res);
  assert.equal(evs.at(-1).type, "error");
  assert.equal(evs.at(-1).kind, "quota");
});

test("worker: stops spending model quota when the client disconnects", async () => {
  const env = baseEnv();
  const { res, ctx } = await call(env, await generateRequest());
  await res.body.cancel(); // the browser went away immediately
  await Promise.all(ctx.pending);
  assert.ok(env.AI.calls.length < 3, `made ${env.AI.calls.length} model calls after disconnect`);
});

test("worker: /api/selftest and /api/models", async () => {
  const post = (path, body) => new Request("https://x.test" + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const t = await (await call(baseEnv(), post("/api/selftest", {}))).res.json();
  assert.equal(t.ok, true);
  const bad = await (await call({}, post("/api/selftest", {}))).res.json();
  assert.equal(bad.ok, false);
  const m = await (await call(baseEnv(), post("/api/models", { provider: "workers-ai" }))).res.json();
  assert.ok(m.ok && m.models.includes("@cf/zai-org/glm-4.7-flash"));
  const nokey = await (await call(baseEnv(), post("/api/models", { provider: "gemini" }))).res.json();
  assert.equal(nokey.ok, false);
  assert.match(nokey.message, /GEMINI_API_KEY/);
  assert.equal((await call(baseEnv(), new Request("https://x.test/nope"))).res.status, 404);
});

test("worker: /api/tunnel requires secrets, KV binding, valid auth, and safe HTTPS URLs", async () => {
  const tunnelReq = (method, body, auth) => new Request("https://x.test/api/tunnel", {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(auth ? { authorization: auth } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

  // 1. Refuses registration when neither TUNNEL_TOKEN nor APP_PASSWORD is set
  const noSecret = await (await call(baseEnv({ STATE: fakeKv() }), tunnelReq("POST", { url: "https://abc.trycloudflare.com" }))).res;
  assert.equal(noSecret.status, 403);

  // 2. Rejects missing or wrong credentials
  const env = baseEnv({ STATE: fakeKv(), TUNNEL_TOKEN: "tok-secret", APP_PASSWORD: "app-secret" });
  assert.equal((await call(env, tunnelReq("POST", { url: "https://abc.trycloudflare.com" }))).res.status, 401);
  assert.equal((await call(env, tunnelReq("POST", { url: "https://abc.trycloudflare.com" }, "Bearer wrong"))).res.status, 401);
  assert.equal((await call(env, tunnelReq("DELETE", null, "Bearer wrong"))).res.status, 401);

  // 3. Requires KV namespace STATE
  const noKv = await (await call(baseEnv({ TUNNEL_TOKEN: "tok-secret" }), tunnelReq("POST", { url: "https://abc.trycloudflare.com" }, "Bearer tok-secret"))).res;
  assert.equal(noKv.status, 503);
  assert.match((await noKv.json()).error, /STATE/);

  // 4. Rejects unsafe / malformed URLs and invalid model/ctx payloads
  for (const bad of [
    {},
    { url: "http://abc.trycloudflare.com" },
    { url: "https://localhost:11434/v1" },
    { url: "https://127.0.0.1/v1" },
    { url: "https://192.168.1.10/v1" },
    { url: "https://user:pass@abc.trycloudflare.com/v1" },
    { url: "https://abc.trycloudflare.com/v1?x=1" },
    { url: "https://abc.trycloudflare.com", model: "bad model name!" },
    { url: "https://abc.trycloudflare.com", ctx: 500 },
  ]) {
    const res = (await call(env, tunnelReq("POST", bad, "Bearer tok-secret"))).res;
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }

  // 5. Accepts Bearer TUNNEL_TOKEN (even when APP_PASSWORD is set) and Basic APP_PASSWORD
  const okReg = await (await call(env, tunnelReq("POST", {
    url: "https://my-pc.trycloudflare.com/",
    model: "qwen2.5-coder:14b",
    ctx: 32768,
    hardware: "NVIDIA RTX 4070 (12 GB VRAM)",
  }, "Bearer tok-secret"))).res;
  assert.equal(okReg.status, 200);
  const regJson = await okReg.json();
  assert.equal(regJson.url, "https://my-pc.trycloudflare.com/v1");
  assert.equal(regJson.model, "qwen2.5-coder:14b");

  // 6. GET /api/tunnel and /api/health report status without leaking the tunnel URL or tokens
  const basicAuth = "Basic " + btoa("veriforge:app-secret");
  const statusRes = await (await call(env, tunnelReq("GET", null, basicAuth))).res.json();
  assert.equal(statusRes.registered, true);
  assert.equal(statusRes.model, "qwen2.5-coder:14b");
  assert.equal(statusRes.ctx, 32768);
  assert.ok(!JSON.stringify(statusRes).includes("trycloudflare.com"));

  const healthBody = await (await call(env, new Request("https://x.test/api/health", { headers: { authorization: basicAuth } }))).res.json();
  assert.equal(healthBody.providers.custom, true);
  assert.equal(healthBody.tunnel_registered, true);
  assert.ok(!JSON.stringify(healthBody).includes("trycloudflare.com"));
  assert.ok(!JSON.stringify(healthBody).includes("tok-secret"));

  // 7. DELETE /api/tunnel unregisters cleanly (also accepts Basic auth)
  const delRes = await (await call(env, tunnelReq("DELETE", null, basicAuth))).res.json();
  assert.equal(delRes.ok, true);
  assert.equal(delRes.registered, false);
  const afterHealth = await (await call(env, new Request("https://x.test/api/health", { headers: { authorization: basicAuth } }))).res.json();
  assert.equal(afterHealth.providers.custom, false);
  assert.equal(afterHealth.tunnel_registered, false);
});

test("worker: /api/tunnel/pair auto-generates a token + installer scripts and UI exposes local setup", async () => {
  const kv = fakeKv();
  const env = baseEnv({ STATE: kv, APP_PASSWORD: "ui-secret" });
  const basicAuth = "Basic " + btoa("veriforge:ui-secret");

  // Unauthenticated pairing is blocked when APP_PASSWORD is set
  assert.equal((await call(env, new Request("https://x.test/api/tunnel/pair", { method: "POST" }))).res.status, 401);

  // Authenticated pairing mints a token without needing TUNNEL_TOKEN secret
  const pairRes = await (await call(env, new Request("https://x.test/api/tunnel/pair", {
    method: "POST",
    headers: { authorization: basicAuth },
  }))).res;
  assert.equal(pairRes.status, 200);
  const pair = await pairRes.json();
  assert.equal(pair.ok, true);
  assert.equal(pair.workerUrl, "https://x.test");
  assert.ok(pair.token.length >= 32);
  assert.match(pair.scripts.windows, new RegExp(pair.token));
  assert.match(pair.scripts.unix, new RegExp(pair.token));

  // The auto-generated token works immediately with POST /api/tunnel
  const regRes = await (await call(env, new Request("https://x.test/api/tunnel", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${pair.token}` },
    body: JSON.stringify({ url: "https://paired-pc.trycloudflare.com", model: "qwen2.5-coder:3b", ctx: 16384 }),
  }))).res;
  assert.equal(regRes.status, 200);

  // Page HTML includes KODE_FACTORY branding, blue-and-white theme, setup modal, and local model controls
  const html = await (await call(env, new Request("https://x.test/", { headers: { authorization: basicAuth } }))).res.text();
  assert.match(html, /<title>KODE_FACTORY \| Coding Task Factory<\/title>/);
  assert.match(html, /<h1>KODE_FACTORY: Coding Task Factory<\/h1>/);
  assert.match(html, /<div class="logo">KF<\/div>/);
  assert.match(html, /--accent:#004b80;/);
  assert.match(html, /#01111e/);
  assert.match(html, /--surface:#ffffff;/);
  assert.match(html, /id="setupModal"/);
  assert.match(html, /id="useLocalBtn"/);
  assert.match(html, /id="pairToken"/);
  assert.match(html, /id="genTokenBtn"/);
  assert.match(html, /Download &amp; Connect Local Model/);

  // When TUNNEL_TOKEN is set without APP_PASSWORD, pairing verifies the token instead of blocking
  const tokEnv = baseEnv({ STATE: fakeKv(), TUNNEL_TOKEN: "manual-tok-123" });
  const h = await (await call(tokEnv, new Request("https://x.test/api/health"))).res.json();
  assert.equal(h.tunnel_token_required_for_pair, true);

  const missingTok = await (await call(tokEnv, new Request("https://x.test/api/tunnel/pair", { method: "POST" }))).res;
  assert.equal(missingTok.status, 401);
  assert.equal((await missingTok.json()).kind, "tunnel_token_required");

  const badTok = await (await call(tokEnv, new Request("https://x.test/api/tunnel/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tunnelToken: "wrong" }),
  }))).res;
  assert.equal(badTok.status, 401);

  const okTok = await (await call(tokEnv, new Request("https://x.test/api/tunnel/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tunnelToken: "manual-tok-123" }),
  }))).res;
  assert.equal(okTok.status, 200);
  const okTokJson = await okTok.json();
  assert.equal(okTokJson.token, "manual-tok-123");
  assert.match(okTokJson.scripts.windows, /manual-tok-123/);
});

test("worker: end-to-end run through a registered fake PC tunnel (self-test, quota fallback, unregister)", async () => {
  const kv = fakeKv();
  const quotaErr = () => new Error("4006: daily free allocation exhausted");
  const quotaAi = fakeAi({ locator: quotaErr, architect: quotaErr, qa_author: quotaErr, ref_swe: quotaErr });
  const env = baseEnv({ AI: quotaAi, STATE: kv, TUNNEL_TOKEN: "pc-secret", APP_PASSWORD: "ui-password" });
  const basicAuth = "Basic " + btoa("veriforge:ui-password");

  const pcCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (!s.startsWith("https://fake-pc.trycloudflare.com/")) return realFetch(url, init);
    if (s.endsWith("/v1/models")) {
      pcCalls.push({ path: "/v1/models" });
      return new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder:14b" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (s.endsWith("/v1/chat/completions")) {
      const body = JSON.parse(init.body);
      const sys = body.messages[0].content;
      pcCalls.push({ path: "/v1/chat/completions", model: body.model });
      let reply;
      if (/calculator/i.test(sys)) reply = { answer: 42 };
      else if (/design one realistic/i.test(sys)) reply = SPEC;
      else if (/runnable automated tests/i.test(sys)) reply = { files: { "tests/test_clamp.py": TESTS["tests/test_clamp.py"].replace("    pass", "    assert True") } };
      else if (/minimal reference implementation/i.test(sys)) reply = { files: SOLUTION };
      else reply = { ok: true };
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const reg = await (await call(env, new Request("https://x.test/api/tunnel", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer pc-secret" },
      body: JSON.stringify({ url: "https://fake-pc.trycloudflare.com/v1", model: "qwen2.5-coder:14b", ctx: 32768 }),
    }))).res.json();
    assert.equal(reg.ok, true);

    const st = await (await call(env, new Request("https://x.test/api/selftest", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: basicAuth },
      body: JSON.stringify({ provider: "custom" }),
    }))).res.json();
    assert.equal(st.ok, true);
    assert.equal(st.model, "qwen2.5-coder:14b");
    assert.equal(st.provider, "custom");

    const { res, ctx } = await call(env, await generateRequest({ headers: { authorization: basicAuth } }));
    const evs = await events(res);
    await Promise.all(ctx.pending);
    const result = evs.at(-1);
    assert.equal(result.type, "result");
    assert.equal(result.result.audit.status, "STATIC_CHECKS_PASSED");
    assert.equal(result.result.audit.provider, "custom");
    assert.equal(result.result.audit.model, "qwen2.5-coder:14b");
    assert.match(result.result.reference_patch, /^\+def clamp/m);
    assert.ok(pcCalls.some((c) => c.path === "/v1/chat/completions" && c.model === "qwen2.5-coder:14b"));

    const unreg = await (await call(env, new Request("https://x.test/api/tunnel", {
      method: "DELETE",
      headers: { authorization: "Bearer pc-secret" },
    }))).res.json();
    assert.equal(unreg.ok, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("worker: direct UI connect (/api/tunnel/connect) works with KV, without KV via signed grant, or with env CUSTOM_LLM_BASE_URL", async () => {
  // 1. When CUSTOM_LLM_BASE_URL is already set in env, /api/tunnel reports registered: true immediately
  const envConfigured = baseEnv({ CUSTOM_LLM_BASE_URL: "https://preset.trycloudflare.com/v1", CUSTOM_LLM_MODEL: "qwen2.5-coder:7b" });
  const presetStatus = await (await call(envConfigured, new Request("https://x.test/api/tunnel"))).res.json();
  assert.equal(presetStatus.registered, true);
  assert.equal(presetStatus.model, "qwen2.5-coder:7b");

  // 2. Without STATE KV, /api/tunnel/connect returns a signed session grant when TUNNEL_TOKEN matches
  const noKvEnv = baseEnv({ TUNNEL_TOKEN: "tok-999" });
  const badConnect = await (await call(noKvEnv, new Request("https://x.test/api/tunnel/connect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://live-pc.trycloudflare.com", tunnelToken: "wrong" }),
  }))).res;
  assert.equal(badConnect.status, 401);

  const okConnect = await (await call(noKvEnv, new Request("https://x.test/api/tunnel/connect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://live-pc.trycloudflare.com", model: "qwen2.5-coder:3b", tunnelToken: "tok-999" }),
  }))).res.json();
  assert.equal(okConnect.ok, true);
  assert.equal(okConnect.mode, "session");
  assert.ok(okConnect.tunnelGrant);

  // 3. Valid grant works on /api/selftest; tampered grant is rejected
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (!s.startsWith("https://live-pc.trycloudflare.com/")) return realFetch(url, init);
    if (s.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder:3b" }] }), { status: 200 });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 42 }) } }] }), { status: 200 });
  };
  try {
    const st = await (await call(noKvEnv, new Request("https://x.test/api/selftest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "custom", tunnelGrant: okConnect.tunnelGrant }),
    }))).res.json();
    assert.equal(st.ok, true);
    assert.equal(st.model, "qwen2.5-coder:3b");

    const forged = await (await call(noKvEnv, new Request("https://x.test/api/selftest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "custom", tunnelGrant: okConnect.tunnelGrant + "tamper" }),
    }))).res.json();
    assert.equal(forged.ok, false);
    assert.match(forged.message, /CUSTOM_LLM_BASE_URL/);
  } finally {
    globalThis.fetch = realFetch;
  }

  // 4. /api/tunnel/kv-setup returns KV setup scripts for Windows and Unix
  const kvRes = await (await call(noKvEnv, new Request("https://x.test/api/tunnel/kv-setup"))).res.json();
  assert.equal(kvRes.ok, true);
  assert.equal(kvRes.scripts.filenameWin, "veriforge-setup-kv.cmd");
  assert.match(kvRes.scripts.unix, /wrangler kv namespace create STATE/);

  // 5. /api/tunnel?probe=1 reports reachable: false and HTTP 530 gives an actionable offline message
  const realFetch2 = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (s.startsWith("https://dead-pc.trycloudflare.com/")) {
      return new Response("error 1033", { status: 530 });
    }
    return realFetch2(url, init);
  };
  try {
    const deadEnv = baseEnv({ CUSTOM_LLM_BASE_URL: "https://dead-pc.trycloudflare.com/v1" });
    const probed = await (await call(deadEnv, new Request("https://x.test/api/tunnel?probe=1"))).res.json();
    assert.equal(probed.registered, true);
    assert.equal(probed.reachable, false);

    const st530 = await (await call(deadEnv, new Request("https://x.test/api/selftest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "custom" }),
    }))).res.json();
    assert.equal(st530.ok, false);
    assert.match(st530.message, /offline or disconnected.*HTTP 530/i);
  } finally {
    globalThis.fetch = realFetch2;
  }
});
