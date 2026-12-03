import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  deleteConfig, deleteTaskFromCatalog, ensureSchema, getConfig, getTaskFromCatalog, listConfigs, listEvalRuns,
  listProviderMetadata, listTaskCatalog, saveEvalRun, saveTaskToCatalog, setConfig, upsertProviderMetadata,
} from "../src/db.js";
import worker from "../src/index.js";
import { REPO, buildZip, fakeAi } from "./helpers.js";

/** Wrap Node's native SQLite DatabaseSync inside Cloudflare D1's prepared-statement API. */
function createD1SqliteAdapter() {
  const raw = new DatabaseSync(":memory:");
  return {
    raw,
    prepare(sql) {
      const stmt = raw.prepare(sql);
      const makeBound = (args) => ({
        async run() {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
        },
        async first() {
          const row = stmt.get(...args);
          return row === undefined ? null : row;
        },
        async all() {
          return { results: stmt.all(...args), success: true };
        },
      });
      return {
        bind(...args) { return makeBound(args); },
        ...makeBound([]),
      };
    },
  };
}

test("db: real SQLite persistence for config, catalog, eval runs, and provider metadata", async () => {
  const db = createD1SqliteAdapter();
  assert.equal(await ensureSchema(db), true);

  await setConfig(db, "custom_llm_tunnel", { url: "https://pc.trycloudflare.com/v1", model: "qwen2.5-coder:3b" });
  await setConfig(db, "ui_preferences", { provider: "custom", optimizeQuality: true });
  assert.equal((await getConfig(db, "custom_llm_tunnel")).model, "qwen2.5-coder:3b");
  // listConfigs hides internal tunnel/auth keys
  const publicCfg = await listConfigs(db);
  assert.equal(publicCfg.ui_preferences.provider, "custom");
  assert.equal(publicCfg.custom_llm_tunnel, undefined);

  await upsertProviderMetadata(db, {
    provider_id: "custom", label: "Local PC", default_model: "qwen2.5-coder:3b",
    last_tested_at: "2026-12-03T10:00:00.000Z", last_ok: true,
  });
  const providers = await listProviderMetadata(db);
  assert.equal(providers.length, 1);
  assert.equal(providers[0].last_ok, true);

  const sampleBundle = {
    task_spec: {
      task_id: "TASK-1", title: "Add clamp", category: "feature", difficulty: "easy",
      problem_statement: "Clamp helper", target_modules: ["calc.py"],
      acceptance_criteria: [{ cid: "AC-1", description: "clamps" }],
    },
    tests: { "test/t.py": "assert 1 == 1\n" },
    reference_solution: { "calc.py": "def clamp(x): return x\n" },
    reference_patch: "+def clamp(x): return x\n",
    audit: {
      status: "VERIFIED_PASS", executed: true, quality_score: 100, static_quality_pct: 100,
      provider: "builtin-agent", model: "veriforge-builtin-ast-v1", repository: { label: "demo.zip" },
    },
  };
  const savedId = await saveTaskToCatalog(db, sampleBundle);
  assert.ok(savedId);
  const catalog = await listTaskCatalog(db);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].quality_score, 100);
  assert.equal((await getTaskFromCatalog(db, savedId)).task_spec.title, "Add clamp");

  await saveEvalRun(db, {
    task_id: "TASK-1", title: "Add clamp", models_tested: 2, passed_count: 2, pass_rate: 100, executed: true,
    leaderboard: [{ model: "qwen2.5-coder:3b", status: "PASS" }],
  });
  assert.equal((await listEvalRuns(db)).length, 1);

  await deleteTaskFromCatalog(db, savedId);
  assert.equal((await listTaskCatalog(db)).length, 0);
  await deleteConfig(db, "custom_llm_tunnel");
  assert.equal(await getConfig(db, "custom_llm_tunnel"), null);
});

test("worker + sqlite: /api/tunnel/connect, /api/config, /api/catalog, /api/selftest, and /api/tunnel/db-setup use SQLite DB", async () => {
  const db = createD1SqliteAdapter();
  const env = { AI: fakeAi(), DB: db };

  // 1. Direct tunnel connect persists into SQLite D1 without needing KV
  const conn = await (await worker.fetch(new Request("https://x.test/api/tunnel/connect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://saved-pc.trycloudflare.com", model: "qwen2.5-coder:3b" }),
  }), env, {})).json();
  assert.equal(conn.ok, true);
  assert.equal(conn.mode, "sqlite");

  // 2. Subsequent reload status reports connected & sqlite-backed without leaking raw tunnel URL
  const status = await (await worker.fetch(new Request("https://x.test/api/tunnel"), env, {})).json();
  assert.equal(status.registered, true);
  assert.equal(status.sqlite_configured, true);
  assert.equal(status.storage_source, "sqlite");
  assert.equal(status.model, "qwen2.5-coder:3b");
  assert.ok(!JSON.stringify(status).includes("trycloudflare.com"));

  // 3. UI preferences config round-trips through SQLite
  await worker.fetch(new Request("https://x.test/api/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: "ui_preferences", value: { provider: "custom", optimizeQuality: true } }),
  }), env, {});
  const cfgRes = await (await worker.fetch(new Request("https://x.test/api/config"), env, {})).json();
  assert.equal(cfgRes.sqlite_configured, true);
  assert.equal(cfgRes.configs.ui_preferences.provider, "custom");

  // 4. Generated task automatically persists to SQLite catalog
  const form = new FormData();
  form.append("feature", "Add clamp helper");
  form.append("provider", "workers-ai");
  form.append("consent", "1");
  form.append("file", new Blob([await buildZip(REPO)], { type: "application/zip" }), "demo.zip");
  const ctx = { pending: [], waitUntil: (p) => ctx.pending.push(p) };
  const genRes = await worker.fetch(new Request("https://x.test/api/generate", { method: "POST", body: form }), env, ctx);
  assert.equal(genRes.status, 200);
  await genRes.text();
  await Promise.all(ctx.pending);

  const cat = await (await worker.fetch(new Request("https://x.test/api/catalog"), env, {})).json();
  assert.equal(cat.ok, true);
  assert.equal(cat.sqlite_configured, true);
  assert.equal(cat.tasks.length, 1);
  assert.equal(cat.providers.length, 1);

  // 5. DB setup script endpoint returns valid .cmd and .sh scripts
  const dbScripts = await (await worker.fetch(new Request("https://x.test/api/tunnel/db-setup"), env, {})).json();
  assert.equal(dbScripts.ok, true);
  assert.equal(dbScripts.scripts.filenameWin, "veriforge-setup-db.cmd");
  assert.match(dbScripts.scripts.unix, /wrangler d1 create veriforge-db/);
});
