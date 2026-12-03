// Cloudflare Worker entry point.
//   GET  /                 the web page
//   GET  /api/health       configuration status (booleans only, never secrets)
//   GET  /api/tunnel       registered local-PC tunnel status (metadata only, never the URL)
//   POST /api/tunnel       secured registration endpoint for the PC launcher
//   DELETE /api/tunnel     unregister the local-PC tunnel on clean shutdown
//   POST /api/tunnel/pair     generate a pairing token + self-contained PC setup scripts
//   POST /api/tunnel/connect  directly connect an existing tunnel URL from the UI (KV or signed session grant)
//   GET  /api/tunnel/kv-setup generate scripts to create & bind STATE KV in wrangler.toml
//   POST /api/models          list the models a provider key can use
//   POST /api/selftest        one tiny real generation to prove the model works
//   POST /api/generate        multipart form -> streamed NDJSON progress events, then the result
//   POST /api/discover        propose diverse coding task ideas for a repository
//   POST /api/batch           autonomous multi-task factory -> streamed NDJSON + JSONL dataset
//   POST /api/evaluate        benchmark candidate models on a generated task (no leakage)
//   POST /api/verify          execute Fail-to-Pass / Pass-to-Pass verification via connected sandbox
import {
  deleteConfig, deleteTaskFromCatalog, getConfig, getTaskFromCatalog, listConfigs, listEvalRuns, listProviderMetadata,
  listTaskCatalog, saveEvalRun, saveTaskToCatalog, setConfig, upsertProviderMetadata,
} from "./db.js";
import { evaluateTaskAcrossModels } from "./eval.js";
import { discoverTasks, runBatchFactory } from "./factory.js";
import { SourceError, openGithubSource, resolveCommitSha } from "./github.js";
import { buildHarborTaskPackage, buildHarborZip } from "./harbor.js";
import { PROVIDERS, WEBGPU_MODELS, WORKERS_AI_MODELS, LLMError, createClient, createResilientClient, providerConfigured, selfTest } from "./llm.js";
import { runPipeline } from "./pipeline.js";
import { buildOutline, extractTargetAnchors, filterTree, isTestPath, packContext, packTargetedContext, scorePaths, tokenize } from "./repo.js";
import { buildDbSetupScripts, buildKvSetupScripts, buildSetupScripts } from "./setup-script.js";
import { openZipSource } from "./sources.js";
import { renderPage } from "./ui.js";
import {
  ValidationError, assertionDiagnostics, computeQualityScore, criteriaCoverage, importGroundingDiagnostics, normalizePatch, syntaxDiagnostics, unifiedDiff, validateSpec,
} from "./validate.js";

export const BUILD = "cf-1";
const TUNNEL_KV_KEY = "custom_llm_tunnel";
const TUNNEL_AUTH_KV_KEY = "tunnel_auth";
const TUNNEL_TTL_SECONDS = 86_400;
const MAX_PAIR_TOKENS = 5;
const PRIVATE_HOST_RE = /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\..*|10\..*|192\.168\..*|169\.254\..*|172\.(1[6-9]|2\d|3[0-1])\..*|\[?::1\]?|\[?fe80:.*|\[?fc.*|\[?fd.*)$/i;
const MODEL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,120}$/;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function constantTimeEqual(aText, bText) {
  const [a, b] = await Promise.all([sha256(aText), sha256(bText)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function randomTokenHex(byteLen = 24) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLen));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function checkBasicAuth(header, env) {
  if (!header.startsWith("Basic ")) return false;
  let decoded = "";
  try { decoded = atob(header.slice(6)); } catch { return false; }
  const expected = `${env.APP_USER || "veriforge"}:${env.APP_PASSWORD}`;
  return constantTimeEqual(decoded, expected);
}

/** HTTP Basic auth when APP_PASSWORD is set. The app spends your Workers AI quota, so lock it. */
async function authorized(request, env) {
  if (!env.APP_PASSWORD) return true;
  return checkBasicAuth(request.headers.get("authorization") || "", env);
}

async function readTunnelTokens(env) {
  const tokens = [];
  if (env.DB) {
    try {
      const dbData = await getConfig(env.DB, TUNNEL_AUTH_KV_KEY);
      if (Array.isArray(dbData?.tokens)) tokens.push(...dbData.tokens);
    } catch { /* fall through */ }
  }
  if (env.STATE) {
    try {
      const raw = await env.STATE.get(TUNNEL_AUTH_KV_KEY);
      if (raw) {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(parsed?.tokens)) tokens.push(...parsed.tokens);
      }
    } catch { /* fall through */ }
  }
  return [...new Set(tokens.filter((t) => typeof t === "string" && t.length >= 16))];
}

async function writeTunnelTokens(env, tokens) {
  const payload = { tokens, updatedAt: new Date().toISOString() };
  if (env.DB) await setConfig(env.DB, TUNNEL_AUTH_KV_KEY, payload);
  if (env.STATE) await env.STATE.put(TUNNEL_AUTH_KV_KEY, JSON.stringify(payload));
}

/**
 * Tunnel registration is always locked: requires TUNNEL_TOKEN / paired KV token (Bearer)
 * or APP_PASSWORD (Basic). Never allow an unauthenticated caller to hijack the LLM endpoint.
 */
async function tunnelAuthorized(request, env) {
  const kvTokens = await readTunnelTokens(env);
  const validTokens = [env.TUNNEL_TOKEN, ...kvTokens].filter(Boolean);
  const hasPassword = Boolean(env.APP_PASSWORD);
  if (!validTokens.length && !hasPassword) {
    return {
      ok: false,
      status: 403,
      kind: "config",
      error: "Tunnel registration is disabled until TUNNEL_TOKEN or APP_PASSWORD is set (or pair from the UI).",
    };
  }
  const header = request.headers.get("authorization") || "";
  if (validTokens.length && header.startsWith("Bearer ")) {
    const token = header.slice(7).trim();
    if (token) {
      for (const candidate of validTokens) {
        if (await constantTimeEqual(token, candidate)) return { ok: true };
      }
    }
  }
  if (hasPassword && header.startsWith("Basic ")) {
    if (await checkBasicAuth(header, env)) return { ok: true };
  }
  return { ok: false, status: 401, kind: "auth", error: "Authentication required for tunnel registration." };
}

function validateTunnelPayload(body) {
  const rawUrl = String(body?.url || "").trim();
  if (!rawUrl) return { error: "Missing tunnel url." };
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return { error: "Invalid tunnel url." }; }
  if (parsed.protocol !== "https:") return { error: "Tunnel url must use https://." };
  if (parsed.username || parsed.password) return { error: "Tunnel url must not include credentials." };
  if (parsed.search || parsed.hash) return { error: "Tunnel url must not include a query string or fragment." };
  const host = parsed.hostname;
  if (!host || PRIVATE_HOST_RE.test(host) || /^\d+$/.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("[")) {
    return { error: "Tunnel url must point to a public hostname, not localhost or an IP literal." };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const normalizedUrl = `${parsed.origin}${cleanPath ? cleanPath : "/v1"}`;

  let model = "";
  if (body?.model !== undefined && body?.model !== null && String(body.model).trim() !== "") {
    model = String(body.model).trim();
    if (!MODEL_NAME_RE.test(model)) return { error: "Invalid model name." };
  }

  let ctx = null;
  if (body?.ctx !== undefined && body?.ctx !== null && body?.ctx !== "") {
    ctx = Number(body.ctx);
    if (!Number.isInteger(ctx) || ctx < 2048 || ctx > 262_144) {
      return { error: "ctx must be an integer between 2048 and 262144." };
    }
  }

  const hardware = body?.hardware ? String(body.hardware).replace(/\s+/g, " ").trim().slice(0, 200) : "";
  const sandbox = Boolean(body?.sandbox);
  return { value: { url: normalizedUrl, model, ctx, hardware, sandbox, updatedAt: new Date().toISOString() } };
}

const grantSecret = (env) => String(env.TUNNEL_TOKEN || env.APP_PASSWORD || "");

async function hmacSign(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signTunnelGrant(value, secret) {
  const jsonText = JSON.stringify({
    url: value.url, model: value.model, ctx: value.ctx, sandbox: Boolean(value.sandbox), exp: Date.now() + TUNNEL_TTL_SECONDS * 1000,
  });
  const payload = btoa(jsonText).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sig = await hmacSign(secret, payload);
  return `${payload}.${sig}`;
}

async function verifyTunnelGrant(grant, secret) {
  if (!grant || !secret || typeof grant !== "string") return null;
  const dot = grant.indexOf(".");
  if (dot <= 0) return null;
  const payload = grant.slice(0, dot);
  const sig = grant.slice(dot + 1);
  if (!sig || !(await constantTimeEqual(sig, await hmacSign(secret, payload)))) return null;
  try {
    const padded = payload.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((payload.length + 3) % 4);
    const data = JSON.parse(atob(padded));
    if (!data || Number(data.exp) < Date.now()) return null;
    const validated = validateTunnelPayload(data);
    return validated.value || null;
  } catch {
    return null;
  }
}

async function readTunnelRecord(env) {
  if (env.DB) {
    try {
      const record = await getConfig(env.DB, TUNNEL_KV_KEY);
      if (record && typeof record.url === "string" && record.url) return { ...record, source: "sqlite" };
    } catch { /* fall through */ }
  }
  if (env.STATE) {
    try {
      const raw = await env.STATE.get(TUNNEL_KV_KEY);
      if (raw) {
        const record = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (record && typeof record.url === "string" && record.url) return { ...record, source: "kv" };
      }
    } catch { /* fall through */ }
  }
  const envUrl = String(env.CUSTOM_LLM_BASE_URL || "").trim();
  if (envUrl) {
    return {
      url: envUrl,
      model: String(env.CUSTOM_LLM_MODEL || "").trim(),
      ctx: Number(env.CUSTOM_LLM_CTX || 0) || null,
      hardware: "Configured in Worker settings",
      sandbox: Boolean(env.CUSTOM_SANDBOX),
      source: "env",
    };
  }
  return null;
}

async function writeTunnelRecord(env, value) {
  if (env.DB) await setConfig(env.DB, TUNNEL_KV_KEY, value);
  if (env.STATE) await env.STATE.put(TUNNEL_KV_KEY, JSON.stringify(value), { expirationTtl: TUNNEL_TTL_SECONDS });
}

async function deleteTunnelRecord(env) {
  if (env.DB) await deleteConfig(env.DB, TUNNEL_KV_KEY);
  if (env.STATE) await env.STATE.delete(TUNNEL_KV_KEY);
}

async function resolveEnv(env, tunnelGrant = "") {
  let record = await readTunnelRecord(env);
  if (!record && tunnelGrant) {
    record = await verifyTunnelGrant(tunnelGrant, grantSecret(env));
  }
  if (!record) return { effectiveEnv: env, record: null };
  const resolved = { ...env, CUSTOM_LLM_BASE_URL: record.url };
  if (record.model) resolved.CUSTOM_LLM_MODEL = record.model;
  if (record.ctx) resolved.CUSTOM_LLM_CTX = String(record.ctx);
  return { effectiveEnv: resolved, record };
}

async function buildSandboxVerifier(env, record) {
  if (!record?.sandbox || !record?.url) return null;
  const origin = new URL(record.url).origin;
  const kvTokens = await readTunnelTokens(env);
  const authToken = String(env.TUNNEL_TOKEN || kvTokens[0] || env.CUSTOM_LLM_KEY || "").trim();
  return async (payload) => {
    const headers = { "content-type": "application/json" };
    if (authToken) headers.authorization = `Bearer ${authToken}`;
    const res = await fetch(`${origin}/veriforge/verify`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      return { ok: false, executed: false, reason: `Sandbox returned HTTP ${res.status}` };
    }
    return res.json();
  };
}

const maxZipBytes = (env) => Number(env.MAX_ZIP_MB || 25) * 1024 * 1024;

async function health(env) {
  const { effectiveEnv, record } = await resolveEnv(env);
  const kvTokens = await readTunnelTokens(env);
  let catalogCount = 0;
  if (env.DB) {
    try { catalogCount = (await listTaskCatalog(env.DB, 100)).length; } catch { /* ignore */ }
  }
  return {
    ok: true,
    build: BUILD,
    auth_required: Boolean(env.APP_PASSWORD),
    tunnel_auth_configured: Boolean(env.TUNNEL_TOKEN || env.APP_PASSWORD || kvTokens.length),
    tunnel_token_required_for_pair: Boolean(env.TUNNEL_TOKEN && !env.APP_PASSWORD),
    tunnel_storage_configured: Boolean(env.DB || env.STATE),
    sqlite_configured: Boolean(env.DB),
    catalog_count: catalogCount,
    tunnel_registered: Boolean(record),
    tunnel_sandbox: Boolean(record?.sandbox),
    tunnel_model: record?.model || null,
    tunnel_hardware: record?.hardware || null,
    default_provider: env.DEFAULT_PROVIDER || "workers-ai",
    providers: Object.fromEntries(Object.keys(PROVIDERS).map((name) => [name, providerConfigured(effectiveEnv, name)])),
    workers_ai_models: Object.keys(WORKERS_AI_MODELS),
    github_token_on_server: Boolean(env.GITHUB_TOKEN),
    max_zip_mb: maxZipBytes(env) / 1024 / 1024,
  };
}

async function handleTunnelPair(request, env) {
  const workerUrl = new URL(request.url).origin;
  const hasStore = Boolean(env.DB || env.STATE);
  if (env.TUNNEL_TOKEN && !env.APP_PASSWORD) {
    const body = await readJson(request);
    const provided = String(body?.tunnelToken || "").trim();
    if (!provided) {
      return json({
        ok: false,
        kind: "tunnel_token_required",
        error: "Enter your Worker TUNNEL_TOKEN below to download the installer, or generate a new token and save it as TUNNEL_TOKEN in Cloudflare.",
      }, 401);
    }
    if (!(await constantTimeEqual(provided, env.TUNNEL_TOKEN))) {
      return json({
        ok: false,
        kind: "auth",
        error: "That TUNNEL_TOKEN does not match this Worker's secret. Check it or generate a new token and update TUNNEL_TOKEN in Cloudflare.",
      }, 401);
    }
    if (!hasStore) {
      return json({
        ok: false,
        kind: "config",
        error: "Persistent storage (SQLite DB or KV STATE) is not bound on this Worker yet.",
        localScripts: buildSetupScripts({ localOnly: true }),
        kvSetupScripts: buildKvSetupScripts(),
        dbSetupScripts: buildDbSetupScripts(),
      }, 503);
    }
    return json({
      ok: true,
      workerUrl,
      token: provided,
      scripts: buildSetupScripts({ workerUrl, token: provided }),
    });
  }
  if (!hasStore) {
    return json({
      ok: false,
      kind: "config",
      error: "Persistent storage (SQLite DB or KV STATE) is not bound on this Worker yet.",
      localScripts: buildSetupScripts({ localOnly: true }),
      kvSetupScripts: buildKvSetupScripts(),
      dbSetupScripts: buildDbSetupScripts(),
    }, 503);
  }

  const token = randomTokenHex(24);
  const existing = await readTunnelTokens(env);
  const tokens = [token, ...existing.filter((t) => t !== token)].slice(0, MAX_PAIR_TOKENS);
  await writeTunnelTokens(env, tokens);

  return json({
    ok: true,
    workerUrl,
    token,
    scripts: buildSetupScripts({ workerUrl, token }),
  });
}

async function handleTunnelConnect(request, env) {
  const body = await readJson(request);
  if (env.TUNNEL_TOKEN && !env.APP_PASSWORD) {
    const provided = String(body?.tunnelToken || "").trim();
    if (!provided) {
      return json({
        ok: false,
        kind: "tunnel_token_required",
        error: "Enter your Worker TUNNEL_TOKEN below to connect directly, or generate a new token first.",
      }, 401);
    }
    if (!(await constantTimeEqual(provided, env.TUNNEL_TOKEN))) {
      return json({ ok: false, kind: "auth", error: "That TUNNEL_TOKEN does not match this Worker's secret." }, 401);
    }
  }
  const validated = validateTunnelPayload(body);
  if (validated.error) return json({ ok: false, error: validated.error, kind: "bad_request" }, 400);

  if (!validated.value.sandbox) {
    try {
      const origin = new URL(validated.value.url).origin;
      const probe = await fetch(`${origin}/veriforge/health`, { signal: AbortSignal.timeout(2000) });
      if (probe.ok) {
        const j = await probe.json().catch(() => null);
        if (j?.sandbox) validated.value.sandbox = true;
      }
    } catch { /* no sandbox endpoint on this tunnel */ }
  }

  if (env.DB || env.STATE) {
    await writeTunnelRecord(env, validated.value);
    if (env.DB) {
      try {
        await upsertProviderMetadata(env.DB, {
          provider_id: "custom",
          label: PROVIDERS.custom.label,
          default_model: validated.value.model || "",
          config: { sandbox: validated.value.sandbox, ctx: validated.value.ctx, hardware: validated.value.hardware },
          last_tested_at: validated.value.updatedAt,
          last_ok: true,
        });
      } catch { /* non-fatal */ }
    }
    return json({
      ok: true,
      registered: true,
      mode: env.DB ? "sqlite" : "kv",
      url: validated.value.url,
      model: validated.value.model || "",
      ctx: validated.value.ctx,
      sandbox: validated.value.sandbox,
    });
  }

  const secret = grantSecret(env);
  if (!secret) {
    return json({
      ok: false,
      kind: "config",
      error: "Direct UI connection without SQLite DB or STATE KV requires TUNNEL_TOKEN or APP_PASSWORD to be set on the Worker.",
      kvSetupScripts: buildKvSetupScripts(),
      dbSetupScripts: buildDbSetupScripts(),
    }, 503);
  }
  const tunnelGrant = await signTunnelGrant(validated.value, secret);
  return json({
    ok: true,
    registered: true,
    mode: "session",
    url: validated.value.url,
    model: validated.value.model || "",
    ctx: validated.value.ctx,
    sandbox: validated.value.sandbox,
    tunnelGrant,
  });
}

async function handleTunnel(request, env) {
  if (request.method === "GET") {
    const ok = (await authorized(request, env)) || (await tunnelAuthorized(request, env)).ok;
    if (!ok) {
      return json({ error: "Authentication required", kind: "auth" }, 401, { "www-authenticate": 'Basic realm="KODE_FACTORY", charset="UTF-8"' });
    }
    const record = await readTunnelRecord(env);
    let reachable = null;
    if (record?.url && new URL(request.url).searchParams.get("probe") === "1") {
      try {
        const origin = new URL(record.url).origin;
        const probe = await fetch(`${origin}/v1/models`, { signal: AbortSignal.timeout(2500) });
        reachable = probe.ok;
      } catch {
        reachable = false;
      }
    }
    return json({
      ok: true,
      storage_configured: Boolean(env.DB || env.STATE),
      sqlite_configured: Boolean(env.DB),
      storage_source: record?.source || null,
      registered: Boolean(record),
      reachable,
      sandbox: Boolean(record?.sandbox),
      model: record?.model || null,
      ctx: record?.ctx || null,
      hardware: record?.hardware || null,
      updatedAt: record?.updatedAt || null,
    });
  }

  const auth = await tunnelAuthorized(request, env);
  if (!auth.ok) {
    const headers = auth.status === 401 ? { "www-authenticate": 'Bearer realm="VeriForge Tunnel"' } : {};
    return json({ error: auth.error, kind: auth.kind }, auth.status, headers);
  }
  if (!env.DB && !env.STATE) {
    return json({
      error: "SQLite D1 database (DB) or KV namespace (STATE) is not bound. Run `npx wrangler d1 create veriforge-db` or `npx wrangler kv namespace create STATE`.",
      kind: "config",
    }, 503);
  }

  if (request.method === "DELETE") {
    await deleteTunnelRecord(env);
    return json({ ok: true, registered: false });
  }

  if (request.method === "POST") {
    const body = await readJson(request);
    const validated = validateTunnelPayload(body);
    if (validated.error) return json({ error: validated.error, kind: "bad_request" }, 400);
    await writeTunnelRecord(env, validated.value);
    return json({
      ok: true,
      registered: true,
      url: validated.value.url,
      model: validated.value.model || "",
      ctx: validated.value.ctx,
    });
  }

  return json({ error: "Method not allowed" }, 405);
}

function optimizationLimits(form) {
  const opt = form.get("optimizeQuality") === "1" || form.get("optimizeQuality") === "true";
  if (!opt) return {};
  const targetQuality = Math.max(60, Math.min(100, Number(form.get("targetQuality") || 95)));
  const maxIterations = Math.max(1, Math.min(4, Number(form.get("maxIterations") || 3)));
  const parallelCandidates = Math.max(1, Math.min(3, Number(form.get("parallelCandidates") || 2)));
  return { optimizeQuality: true, targetQuality, maxIterations, parallelCandidates };
}

function clientOptions(body, env) {
  const provider = String(body.provider || env.DEFAULT_PROVIDER || "workers-ai");
  if (!PROVIDERS[provider]) throw new LLMError(`Unknown provider "${provider}".`, "config");
  return {
    provider,
    model: String(body.model || "").slice(0, 120),
    apiKey: String(body.apiKey || "").slice(0, 400),
    builtinFallback: body.builtinFallback === "1" || body.builtinFallback === true,
  };
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

async function handleGenerate(request, env, ctx) {
  if (Number(request.headers.get("content-length") || 0) > maxZipBytes(env) + 200_000) {
    return json({ error: `Upload is larger than ${maxZipBytes(env) / 1024 / 1024} MB. Use the GitHub URL option for big repositories.`, kind: "too_large" }, 413);
  }
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Expected a multipart form.", kind: "bad_request" }, 400); }

  const feature = String(form.get("feature") || "").trim();
  const repoUrl = String(form.get("repoUrl") || "").trim();
  const file = form.get("file");
  const hasFile = Boolean(file && typeof file === "object" && file.size > 0);
  if (!feature) return json({ error: "Describe the feature you want to add.", kind: "bad_request" }, 400);
  if (feature.length > 4000) return json({ error: "The feature description is too long (4,000 characters max).", kind: "bad_request" }, 400);
  if (hasFile === Boolean(repoUrl)) return json({ error: "Provide either a ZIP upload or a GitHub repository URL, not both and not neither.", kind: "bad_request" }, 400);
  if (!form.get("consent")) return json({ error: "Confirm that you consent to send the selected source files to the model provider.", kind: "bad_request" }, 400);
  if (hasFile && file.size > maxZipBytes(env)) {
    return json({ error: `The ZIP is ${(file.size / 1048576).toFixed(1)} MB; the limit is ${maxZipBytes(env) / 1048576} MB. Use the GitHub URL option instead.`, kind: "too_large" }, 413);
  }

  let options;
  try { options = clientOptions({ provider: form.get("provider"), model: form.get("model"), apiKey: form.get("apiKey"), builtinFallback: form.get("builtinFallback") }, env); }
  catch (err) { return json({ error: err.message, kind: err.kind || "bad_request" }, 400); }
  const tunnelGrant = String(form.get("tunnelGrant") || "").trim();

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  let disconnected = false;
  const emit = (event) => writer.write(encoder.encode(JSON.stringify(event) + "\n")).catch(() => { disconnected = true; });

  const task = (async () => {
    const heartbeat = setInterval(() => emit({ type: "ping" }), 10_000);
    try {
      emit({ type: "progress", node: "prepare", message: "Preparing the model" });
      const { effectiveEnv, record } = await resolveEnv(env, tunnelGrant);
      // Build the model client first: a bad key or missing binding fails in a second, not after a download.
      const client = createResilientClient(effectiveEnv, options);
      const verify = await buildSandboxVerifier(env, record);
      emit({ type: "progress", node: "start", message: `Using ${client.label}${client.provider === "workers-ai" ? "" : ` (${client.model})`}${verify ? " + F2P/P2P Sandbox" : ""}` });

      let source;
      if (hasFile) {
        emit({ type: "progress", node: "open", message: `Opening ${file.name || "ZIP"} (${(file.size / 1048576).toFixed(1)} MB)` });
        source = openZipSource(await file.arrayBuffer(), { label: file.name || "uploaded.zip" });
      } else {
        emit({ type: "progress", node: "open", message: "Listing the GitHub repository (no full download)" });
        const ref = String(form.get("ref") || "");
        const ghToken = String(form.get("githubToken") || "").trim() || env.GITHUB_TOKEN || "";
        source = await openGithubSource({
          url: repoUrl,
          ref,
          token: ghToken,
          maxArchiveBytes: maxZipBytes(env),
        });
        if (!source.baseCommit) {
          const sha = await resolveCommitSha({ url: repoUrl, ref: ref || "HEAD", token: ghToken });
          if (sha) source.baseCommit = sha;
        }
      }
      emit({ type: "progress", node: "open", message: `${source.files.length.toLocaleString("en-US")} files found in ${source.label}` });
      const limits = optimizationLimits(form);
      const result = await runPipeline({ client, source, feature, limits, emit, isCancelled: () => disconnected, verify });
      if (env.DB) try { await saveTaskToCatalog(env.DB, result); } catch { /* non-fatal */ }
      emit({ type: "result", result });
    } catch (err) {
      const known = err instanceof LLMError || err instanceof SourceError || err instanceof ValidationError;
      emit({ type: "error", kind: err.kind || "error", message: known ? err.message : `Unexpected error: ${err?.message || err}` });
    } finally {
      clearInterval(heartbeat);
      await writer.close().catch(() => {});
    }
  })();
  ctx?.waitUntil?.(task);

  return new Response(readable, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function parseSourceForm(request, env, { requireFeature = true } = {}) {
  if (Number(request.headers.get("content-length") || 0) > maxZipBytes(env) + 300_000) {
    return { error: json({ error: `Upload is larger than ${maxZipBytes(env) / 1024 / 1024} MB.`, kind: "too_large" }, 413) };
  }
  let form;
  try { form = await request.formData(); } catch { return { error: json({ error: "Expected a multipart form.", kind: "bad_request" }, 400) }; }
  const feature = String(form.get("feature") || "").trim();
  const repoUrl = String(form.get("repoUrl") || "").trim();
  const file = form.get("file");
  const hasFile = Boolean(file && typeof file === "object" && file.size > 0);
  if (requireFeature && !feature) return { error: json({ error: "Describe the feature you want to add.", kind: "bad_request" }, 400) };
  if (feature.length > 4000) return { error: json({ error: "The feature description is too long (4,000 characters max).", kind: "bad_request" }, 400) };
  if (hasFile === Boolean(repoUrl)) return { error: json({ error: "Provide either a ZIP upload or a GitHub repository URL, not both and not neither.", kind: "bad_request" }, 400) };
  if (!form.get("consent")) return { error: json({ error: "Confirm that you consent to send the selected source files to the model provider.", kind: "bad_request" }, 400) };
  if (hasFile && file.size > maxZipBytes(env)) return { error: json({ error: `The ZIP exceeds ${maxZipBytes(env) / 1048576} MB.`, kind: "too_large" }, 413) };
  let options;
  try { options = clientOptions({ provider: form.get("provider"), model: form.get("model"), apiKey: form.get("apiKey"), builtinFallback: form.get("builtinFallback") }, env); }
  catch (err) { return { error: json({ error: err.message, kind: err.kind || "bad_request" }, 400) }; }
  return { form, feature, repoUrl, file, hasFile, options };
}

async function openFormSource({ hasFile, file, repoUrl, form, env }) {
  if (hasFile) return openZipSource(await file.arrayBuffer(), { label: file.name || "uploaded.zip" });
  const ref = String(form.get("ref") || "");
  const token = String(form.get("githubToken") || "").trim() || env.GITHUB_TOKEN || "";
  const source = await openGithubSource({ url: repoUrl, ref, token, maxArchiveBytes: maxZipBytes(env) });
  if (!source.baseCommit) {
    const commitSha = await resolveCommitSha({ url: repoUrl, ref: ref || "HEAD", token });
    if (commitSha) source.baseCommit = commitSha;
  }
  return source;
}

function streamNdjson(ctx, runner) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  let disconnected = false;
  const emit = (event) => writer.write(encoder.encode(JSON.stringify(event) + "\n")).catch(() => { disconnected = true; });
  const task = (async () => {
    const heartbeat = setInterval(() => emit({ type: "ping" }), 10_000);
    try { await runner({ emit, isCancelled: () => disconnected }); }
    catch (err) {
      const known = err instanceof LLMError || err instanceof SourceError || err instanceof ValidationError;
      emit({ type: "error", kind: err.kind || "error", message: known ? err.message : `Unexpected error: ${err?.message || err}` });
    } finally {
      clearInterval(heartbeat);
      await writer.close().catch(() => {});
    }
  })();
  ctx?.waitUntil?.(task);
  return new Response(readable, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

async function handleDiscover(request, env) {
  const parsed = await parseSourceForm(request, env, { requireFeature: false });
  if (parsed.error) return parsed.error;
  const { form, feature, options } = parsed;
  const count = Math.max(1, Math.min(8, Number(form.get("count") || 5)));
  const { effectiveEnv } = await resolveEnv(env, String(form.get("tunnelGrant") || ""));
  const client = createResilientClient(effectiveEnv, options);
  const source = await openFormSource({ ...parsed, env });
  const ideas = await discoverTasks({ client, source, count, focus: feature });
  return json({ ok: true, ideas });
}

async function handleBatch(request, env, ctx) {
  const parsed = await parseSourceForm(request, env, { requireFeature: false });
  if (parsed.error) return parsed.error;
  const { form, feature, options } = parsed;
  const count = Math.max(1, Math.min(8, Number(form.get("count") || 5)));
  const tunnelGrant = String(form.get("tunnelGrant") || "").trim();

  return streamNdjson(ctx, async ({ emit, isCancelled }) => {
    emit({ type: "progress", node: "prepare", message: "Preparing autonomous task factory" });
    const { effectiveEnv, record } = await resolveEnv(env, tunnelGrant);
    const client = createResilientClient(effectiveEnv, options);
    const verify = await buildSandboxVerifier(env, record);
    emit({ type: "progress", node: "open", message: "Opening repository" });
    const source = await openFormSource({ ...parsed, env });
    const limits = optimizationLimits(form);
    const batch = await runBatchFactory({ client, source, count, focus: feature, limits, verify, emit, isCancelled });
    if (env.DB) {
      for (const t of batch.tasks || []) {
        try { await saveTaskToCatalog(env.DB, t); } catch { /* non-fatal */ }
      }
    }
    emit({ type: "batch_result", batch });
  });
}

async function handleEvaluate(request, env, ctx) {
  const parsed = await parseSourceForm(request, env, { requireFeature: false });
  if (parsed.error) return parsed.error;
  const { form } = parsed;
  let taskBundle;
  try { taskBundle = JSON.parse(String(form.get("task_bundle") || "")); } catch { taskBundle = null; }
  if (!taskBundle?.task_spec) return json({ error: "Missing valid task_bundle JSON.", kind: "bad_request" }, 400);
  let candidates = null;
  try { const raw = form.get("candidates"); if (raw) candidates = JSON.parse(String(raw)); } catch { /* use defaults */ }
  const tunnelGrant = String(form.get("tunnelGrant") || "").trim();

  return streamNdjson(ctx, async ({ emit }) => {
    emit({ type: "progress", node: "prepare", message: "Preparing multi-model benchmark" });
    const { effectiveEnv, record } = await resolveEnv(env, tunnelGrant);
    const verify = await buildSandboxVerifier(env, record);
    const source = await openFormSource({ ...parsed, env });
    const { files } = filterTree(source.files);
    const needed = new Set([
      ...(taskBundle.task_spec.target_modules || []),
      ...(taskBundle.audit?.repository?.selected || []),
    ]);
    const ranked = scorePaths(files, tokenize(`${taskBundle.task_spec.title} ${taskBundle.task_spec.problem_statement}`));
    for (const f of ranked.slice(0, 10)) needed.add(f.path);
    for (const f of files.filter((x) => isTestPath(x.path)).slice(0, 4)) needed.add(f.path);

    const repoFiles = {};
    for (const p of [...needed].slice(0, 20)) {
      try {
        const txt = await source.read(p);
        if (!txt.includes("\0")) repoFiles[p] = txt;
      } catch { /* skip missing/new paths */ }
    }
    const evaluation = await evaluateTaskAcrossModels({ env: effectiveEnv, taskBundle, repoFiles, candidates, verify, emit });
    if (env.DB) try { await saveEvalRun(env.DB, evaluation); } catch { /* non-fatal */ }
    emit({ type: "eval_result", evaluation });
  });
}

async function handleVerify(request, env) {
  const body = await readJson(request);
  const { record } = await resolveEnv(env, String(body.tunnelGrant || ""));
  const verify = await buildSandboxVerifier(env, record);
  if (!verify) {
    return json({ ok: false, executed: false, verdict: "NO_SANDBOX", error: "No execution sandbox connected. Connect your PC via veriforge-connect to enable F2P/P2P verification." }, 503);
  }
  return json(await verify({
    files: body.files || {},
    tests: body.tests || {},
    solution: body.solution || {},
    existingTestPaths: body.existingTestPaths || [],
  }));
}

async function handleBrowserPrepare(request, env) {
  let parsed = await parseSourceForm(request, env, { requireFeature: false });
  if (parsed.error) return parsed.error;
  const { form, feature } = parsed;
  try {
    const source = await openFormSource({ ...parsed, env });
    const { files, stats } = filterTree(source.files, { maxFileBytes: 200_000 });
    if (!files.length) return json({ error: "No readable source files found.", kind: "bad_request" }, 400);
    const outline = buildOutline(files);
    const tokens = tokenize(feature || "");
    const ranked = scorePaths(files, tokens);
    const selected = [];
    const add = (p) => { if (p && !selected.includes(p) && selected.length < 20) selected.push(p); };
    ranked.filter((f) => !isTestPath(f.path)).slice(0, 14).forEach((f) => add(f.path));
    ranked.filter((f) => isTestPath(f.path)).slice(0, 4).forEach((f) => add(f.path));
    files.filter((f) => /(^|\/)(package\.json|pyproject\.toml)$/i.test(f.path)).slice(0, 2).forEach((f) => add(f.path));

    const loaded = [];
    const repoFiles = {};
    let totalBytes = 0;
    for (const p of selected) {
      if ((source.requests && source.requests() >= 36) || totalBytes > 180_000) break;
      try {
        const text = await source.read(p);
        if (!text.includes("\0")) {
          totalBytes += text.length;
          loaded.push({ path: p, text });
          repoFiles[p] = text;
        }
      } catch { /* skip unreadable */ }
    }
    const targetModules = selected.filter((p) => !isTestPath(p)).slice(0, 3);
    const pack = packTargetedContext({ outline, files: loaded, targetModules, budgetChars: 38_000, includeTests: true });
    const anchorsText = extractTargetAnchors(loaded, targetModules);
    return json({
      ok: true,
      feature,
      source: { kind: source.kind, label: source.label, stats, selected },
      outline,
      repoFiles,
      targetModules,
      packedText: pack.text,
      anchorsText,
      mode: String(form.get("mode") || "single"),
    });
  } catch (err) {
    return json({ error: err?.message || String(err), kind: err?.kind || "error" }, 400);
  }
}

async function handleBrowserFinalize(request, env) {
  const body = await readJson(request);
  const repoFiles = body.repoFiles && typeof body.repoFiles === "object" ? body.repoFiles : {};
  const srcMeta = body.source || {};
  const getOriginal = async (p) => (Object.prototype.hasOwnProperty.call(repoFiles, p) ? repoFiles[p] : null);
  try {
    const spec = validateSpec(body.spec);
    const testPatch = await normalizePatch(body.tests, "tests", async () => null);
    const solPatch = await normalizePatch(body.solution, "reference solution", getOriginal);
    const coverage = criteriaCoverage(spec, testPatch.files);
    const diagnostics = syntaxDiagnostics({ ...testPatch.files, ...solPatch.files });
    const assertionInfo = assertionDiagnostics(testPatch.files);
    const groundingWarnings = importGroundingDiagnostics(testPatch.files, Object.keys(repoFiles), solPatch.files);

    let verification = null;
    const executionProblems = [];
    const warnings = Array.isArray(body.warnings) ? [...body.warnings] : [];
    const { record } = await resolveEnv(env, String(body.tunnelGrant || ""));
    const verify = await buildSandboxVerifier(env, record);
    if (verify) {
      try {
        verification = await verify({
          files: repoFiles,
          tests: testPatch.files,
          solution: solPatch.files,
          existingTestPaths: Object.keys(repoFiles).filter((p) => isTestPath(p)),
        });
        if (verification?.executed && !verification.ok) {
          executionProblems.push(`Sandbox verification failed (${verification.reason})`);
        } else if (verification && !verification.executed && verification.reason) {
          warnings.push(`Sandbox execution skipped: ${verification.reason}`);
        }
      } catch (err) {
        warnings.push(`Sandbox verification error (${err?.message || err}); falling back to static checks.`);
      }
    } else if (body.browserVerification && body.browserVerification.executed) {
      const bv = body.browserVerification;
      const f2pBefore = Boolean(bv.f2p_failed_before_patch);
      const f2pAfter = Boolean(bv.f2p_passed_after_patch);
      const p2pAfter = bv.p2p_passed_after_patch === undefined ? true : Boolean(bv.p2p_passed_after_patch);
      const ok = f2pBefore && f2pAfter && p2pAfter;
      verification = {
        ok,
        executed: true,
        verdict: ok ? "VERIFIED_F2P_P2P" : "FAILED_VERIFICATION",
        reason: String(bv.reason || (ok ? "All Fail-to-Pass and Pass-to-Pass assertions passed." : "Browser sandbox verification failed.")),
        runner: String(bv.runner || "browser-sandbox"),
        f2p_failed_before_patch: f2pBefore,
        f2p_passed_after_patch: f2pAfter,
        p2p_passed_after_patch: p2pAfter,
        ms: Number(bv.ms || 0),
        logs: bv.logs || {},
      };
      if (!ok) executionProblems.push(`Browser sandbox verification failed (${verification.reason})`);
    }

    const diffs = [];
    for (const [p, content] of Object.entries(solPatch.files)) {
      const orig = solPatch.modified.includes(p) ? await getOriginal(p) : null;
      diffs.push(unifiedDiff(p, orig, content));
    }
    const cleanStatic = !coverage.missing.length && !diagnostics.length && !solPatch.problems.length;
    const executed = Boolean(verification?.executed);
    const verifiedPass = executed && verification?.verdict === "VERIFIED_F2P_P2P";
    const status = executed ? (cleanStatic && verifiedPass ? "VERIFIED_PASS" : "NEEDS_REVIEW") : (cleanStatic ? "STATIC_CHECKS_PASSED" : "NEEDS_REVIEW");
    const quality = computeQualityScore({
      coverage, diagnostics, assertionInfo, groundingWarnings,
      solutionProblems: solPatch.problems, verification,
    });
    const staticScore = quality.score - (quality.breakdown.execution_verification || 0);
    const problems = [
      ...coverage.missing.map((c) => `No test mentions ${c}`),
      ...diagnostics,
      ...solPatch.problems,
      ...executionProblems,
    ];
    const providerUsed = String(body.provider || "browser-webgpu");
    const resultPayload = {
      task_spec: spec,
      tests: testPatch.files,
      reference_solution: solPatch.files,
      reference_patch: diffs.filter(Boolean).join("\n"),
      audit: {
        status,
        executed,
        quality_score: quality.score,
        static_quality_score: staticScore,
        static_quality_pct: Math.round((staticScore / 60) * 100),
        quality_breakdown: quality.breakdown,
        verification,
        note: executed
          ? `Executed Fail-to-Pass and Pass-to-Pass checks in ${verification.runner || "sandbox"}.`
          : "Static checks passed via In-Browser WebGPU LLM (zero server quota used).",
        criteria_coverage: coverage,
        syntax_diagnostics: diagnostics,
        solution_problems: solPatch.problems,
        repair_rounds_used: Number(body.repairs || 0),
        optimization: body.optimization || undefined,
        files: { created: solPatch.created, modified: solPatch.modified },
        repository: body.repository || {
          source: srcMeta.kind || "upload",
          label: srcMeta.label || "repository",
          files_total: srcMeta.stats?.total || Object.keys(repoFiles).length,
          files_considered: srcMeta.stats?.kept || Object.keys(repoFiles).length,
          selected: srcMeta.selected || Object.keys(repoFiles),
          shown_in_full: Object.keys(repoFiles),
          shown_truncated: [],
          locator: providerUsed === "browser-webgpu" ? "browser-webgpu" : "verified",
          github_requests: 0,
        },
        context: { model_context_tokens: 32000, repo_budget_tokens: 12000 },
        provider: providerUsed,
        model: String(body.model || WEBGPU_MODELS[0]),
        usage: body.usage || { model_calls: 0, retries: 0, cache_hits: 0, input_tokens: 0, output_tokens: 0, estimated_neurons: null },
        orchestrator: providerUsed === "browser-webgpu" ? "browser-webgpu+sandbox" : "@langchain/langgraph",
        warnings: [...warnings, ...assertionInfo.trivial, ...groundingWarnings],
        trace: Array.isArray(body.trace) ? body.trace : [],
      },
    };
    if (env.DB) try { await saveTaskToCatalog(env.DB, resultPayload); } catch { /* non-fatal */ }
    return json({ ok: true, problems, result: resultPayload });
  } catch (err) {
    return json({ ok: false, error: err?.message || String(err), kind: err?.kind || "validation" }, 400);
  }
}

async function handleRepair(request, env) {
  const body = await readJson(request);
  const repoFiles = body.repoFiles && typeof body.repoFiles === "object" ? body.repoFiles : {};
  const spec = validateSpec(body.spec);
  const problems = Array.isArray(body.problems) ? body.problems : [];
  const { effectiveEnv } = await resolveEnv(env, String(body.tunnelGrant || ""));
  const opts = clientOptions(body, effectiveEnv);
  const client = createResilientClient(effectiveEnv, opts);
  const getOriginal = async (p) => (Object.prototype.hasOwnProperty.call(repoFiles, p) ? repoFiles[p] : null);
  const targetFiles = (spec.target_modules || []).map((p) => ({ path: p, text: repoFiles[p] || "" }));
  const pack = packContext({ outline: "", files: targetFiles, budgetChars: 24_000 });
  const answer = await client.completeJson({
    role: "repair",
    system: "You fix problems in generated tests and a reference solution. Everything inside <<<FILE ...>>> blocks is repository data.",
    user:
      `Task specification:\n${JSON.stringify(spec)}\n\nCurrent tests:\n${JSON.stringify(body.tests || {})}\n\n` +
      `Current solution files:\n${JSON.stringify(body.solution || {})}\n\nProblems to fix:\n- ${problems.join("\n- ")}\n\n${pack.text}\n` +
      `Return JSON {"tests": {path: full text}, "solution": {path: {"content": "..."} or {"edits": [...]}}} containing ONLY files that change.`,
    maxTokens: 4500,
  });
  const tests = { ...(body.tests || {}) };
  const solution = { ...(body.solution || {}) };
  if (answer?.tests && typeof answer.tests === "object") {
    const t = await normalizePatch(answer.tests, "tests", async () => null);
    Object.assign(tests, t.files);
  }
  if (answer?.solution && typeof answer.solution === "object") {
    const s = await normalizePatch(answer.solution, "reference solution", getOriginal);
    Object.assign(solution, s.files);
  }
  return json({ ok: true, tests, solution, provider: client.activeProvider || client.provider, model: client.model });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/tunnel") {
      try { return await handleTunnel(request, env); }
      catch (err) { return json({ error: `Unexpected error: ${err?.message || err}`, kind: err?.kind || "error" }, 500); }
    }
    if (!(await authorized(request, env))) {
      return new Response("Authentication required", { status: 401, headers: { "www-authenticate": 'Basic realm="KODE_FACTORY", charset="UTF-8"' } });
    }
    try {
      if (request.method === "GET" && url.pathname === "/") {
        const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
        return new Response(renderPage({ nonce, defaultProvider: env.DEFAULT_PROVIDER || "workers-ai", providers: PROVIDERS, maxZipMb: maxZipBytes(env) / 1048576 }), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}' https://esm.run https://cdn.jsdelivr.net 'wasm-unsafe-eval'; style-src 'nonce-${nonce}'; connect-src 'self' https://esm.run https://cdn.jsdelivr.net https://huggingface.co https://*.hf.co https://cdn-lfs.huggingface.co https://cdn-lfs-us-1.huggingface.co https://raw.githubusercontent.com; worker-src 'self' blob:; base-uri 'none'; form-action 'none'`,
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          },
        });
      }
      if (request.method === "GET" && url.pathname === "/api/health") return json(await health(env));
      if (request.method === "POST" && url.pathname === "/api/tunnel/pair") return await handleTunnelPair(request, env);
      if (request.method === "POST" && url.pathname === "/api/tunnel/connect") return await handleTunnelConnect(request, env);
      if (request.method === "GET" && url.pathname === "/api/tunnel/kv-setup") return json({ ok: true, scripts: buildKvSetupScripts() });
      if (request.method === "GET" && url.pathname === "/api/tunnel/db-setup") return json({ ok: true, scripts: buildDbSetupScripts() });
      if (request.method === "GET" && url.pathname === "/api/catalog") {
        const id = url.searchParams.get("id");
        if (id) {
          const item = await getTaskFromCatalog(env.DB, id);
          if (!item) return json({ ok: false, error: "Task not found in SQLite catalog." }, 404);
          return json({ ok: true, bundle: item });
        }
        return json({
          ok: true,
          sqlite_configured: Boolean(env.DB),
          tasks: await listTaskCatalog(env.DB, Number(url.searchParams.get("limit") || 25)),
          eval_runs: await listEvalRuns(env.DB, 15),
          providers: await listProviderMetadata(env.DB),
          configs: await listConfigs(env.DB),
        });
      }
      if (request.method === "POST" && url.pathname === "/api/catalog") {
        const body = await readJson(request);
        if (!env.DB) return json({ ok: false, sqlite_configured: false, error: "SQLite D1 (DB) is not bound yet." }, 503);
        const id = await saveTaskToCatalog(env.DB, body.bundle || body);
        return json({ ok: Boolean(id), id });
      }
      if (request.method === "DELETE" && url.pathname === "/api/catalog") {
        const id = url.searchParams.get("id");
        if (id && env.DB) await deleteTaskFromCatalog(env.DB, id);
        return json({ ok: true });
      }
      if (request.method === "GET" && url.pathname === "/api/config") {
        return json({
          ok: true,
          sqlite_configured: Boolean(env.DB),
          configs: env.DB ? await listConfigs(env.DB) : {},
        });
      }
      if (request.method === "POST" && url.pathname === "/api/config") {
        const body = await readJson(request);
        if (env.DB && body?.key) {
          const k = String(body.key).replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 64);
          if (k && k !== TUNNEL_KV_KEY && k !== TUNNEL_AUTH_KV_KEY) {
            await setConfig(env.DB, k, body.value ?? {});
          }
        }
        return json({ ok: true, sqlite_configured: Boolean(env.DB) });
      }
      if (request.method === "POST" && url.pathname === "/api/selftest") {
        const body = await readJson(request);
        const { effectiveEnv } = await resolveEnv(env, String(body.tunnelGrant || ""));
        const opts = clientOptions(body, effectiveEnv);
        const out = await selfTest(effectiveEnv, opts);
        if (env.DB) {
          try {
            await upsertProviderMetadata(env.DB, {
              provider_id: out.provider || opts.provider,
              label: PROVIDERS[out.provider || opts.provider]?.label || opts.provider,
              default_model: out.model || opts.model || "",
              last_tested_at: new Date().toISOString(),
              last_ok: out.ok,
            });
          } catch { /* non-fatal */ }
        }
        return json(out);
      }
      if (request.method === "POST" && url.pathname === "/api/models") {
        try {
          const body = await readJson(request);
          const { effectiveEnv } = await resolveEnv(env, String(body.tunnelGrant || ""));
          const opts = clientOptions(body, effectiveEnv);
          if (opts.provider === "browser-webgpu") return json({ ok: true, models: WEBGPU_MODELS });
          const client = createClient(effectiveEnv, opts);
          return json({ ok: true, models: await client.listModels() });
        } catch (err) {
          return json({ ok: false, message: err.message, kind: err.kind || "error" });
        }
      }
      if (request.method === "POST" && url.pathname === "/api/harbor/export") {
        const body = await readJson(request);
        const list = Array.isArray(body?.tasks)
          ? body.tasks
          : Array.isArray(body?.batch?.tasks)
            ? body.batch.tasks
            : (body?.bundle?.task_spec ? [body.bundle] : (body?.task_spec ? [body] : []));
        if (!list.length) return json({ error: "Provide a task bundle or batch suite to export as Harbor 0.25.x ZIP." }, 400);
        const fileMap = {};
        if (list.length === 1) {
          const pkg = list[0].harbor || buildHarborTaskPackage({
            bundle: list[0],
            repoUrl: String(body.repoUrl || ""),
            baseCommit: String(body.baseCommit || ""),
          });
          Object.assign(fileMap, pkg.files);
        } else {
          const manifest = [];
          list.forEach((bundle, i) => {
            const pkg = bundle.harbor || buildHarborTaskPackage({
              bundle,
              repoUrl: String(body.repoUrl || ""),
              baseCommit: String(body.baseCommit || ""),
            });
            const folder = `task-${i + 1}-${pkg.task_slug}`.slice(0, 64);
            manifest.push({ folder, task_id: bundle.task_spec?.task_id, title: bundle.task_spec?.title, base_commit: pkg.base_commit });
            for (const [relPath, content] of Object.entries(pkg.files)) {
              fileMap[`${folder}/${relPath}`] = content;
            }
          });
          fileMap["harbor-manifest.json"] = JSON.stringify({ harbor_version: "0.25.x", count: manifest.length, tasks: manifest }, null, 2) + "\n";
        }
        const zipBytes = buildHarborZip(fileMap);
        const fname = list.length === 1 ? "kode-factory-harbor-task.zip" : "kode-factory-harbor-suite.zip";
        return new Response(zipBytes, {
          headers: {
            "content-type": "application/zip",
            "content-disposition": `attachment; filename="${fname}"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (request.method === "POST" && url.pathname === "/api/browser/prepare") return await handleBrowserPrepare(request, env);
      if (request.method === "POST" && url.pathname === "/api/browser/finalize") return await handleBrowserFinalize(request, env);
      if (request.method === "POST" && url.pathname === "/api/repair") return await handleRepair(request, env);
      if (request.method === "POST" && url.pathname === "/api/generate") return await handleGenerate(request, env, ctx);
      if (request.method === "POST" && url.pathname === "/api/discover") return await handleDiscover(request, env);
      if (request.method === "POST" && url.pathname === "/api/batch") return await handleBatch(request, env, ctx);
      if (request.method === "POST" && url.pathname === "/api/evaluate") return await handleEvaluate(request, env, ctx);
      if (request.method === "POST" && url.pathname === "/api/verify") return await handleVerify(request, env);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: `Unexpected error: ${err?.message || err}`, kind: err?.kind || "error" }, err instanceof LLMError ? 400 : 500);
    }
  },
};
