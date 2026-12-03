// Serverless SQLite persistence layer (Cloudflare D1 `env.DB` / D1-compatible SQLite adapter).
// Stores setup & tunnel configurations, generated task catalog, provider metadata, and evaluation leaderboards.

const initializedDbs = new WeakSet();

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS vf_config (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vf_catalog (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    repo_label TEXT,
    title TEXT NOT NULL,
    category TEXT,
    difficulty TEXT,
    provider TEXT,
    model TEXT,
    status TEXT,
    quality_score INTEGER,
    static_quality_pct INTEGER,
    executed INTEGER DEFAULT 0,
    target_modules_json TEXT,
    bundle_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vf_eval_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT,
    title TEXT,
    models_tested INTEGER,
    passed_count INTEGER,
    pass_rate INTEGER,
    executed INTEGER DEFAULT 0,
    leaderboard_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS vf_provider_catalog (
    provider_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    default_model TEXT,
    config_json TEXT,
    last_tested_at TEXT,
    last_ok INTEGER
  )`,
];

/** Ensure all SQLite tables exist on the given D1/SQLite database binding. */
export async function ensureSchema(db) {
  if (!db) return false;
  if (initializedDbs.has(db)) return true;
  for (const sql of SCHEMA_STATEMENTS) {
    await db.prepare(sql).run();
  }
  initializedDbs.add(db);
  return true;
}

export async function getConfig(db, key) {
  if (!db) return null;
  await ensureSchema(db);
  const row = await db.prepare("SELECT value_json, updated_at FROM vf_config WHERE key = ?").bind(String(key)).first();
  if (!row) return null;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return null;
  }
}

export async function setConfig(db, key, value) {
  if (!db) return false;
  await ensureSchema(db);
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO vf_config (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
    .bind(String(key), JSON.stringify(value), now)
    .run();
  return true;
}

export async function deleteConfig(db, key) {
  if (!db) return false;
  await ensureSchema(db);
  await db.prepare("DELETE FROM vf_config WHERE key = ?").bind(String(key)).run();
  return true;
}

export async function listConfigs(db) {
  if (!db) return {};
  await ensureSchema(db);
  const res = await db.prepare("SELECT key, value_json FROM vf_config ORDER BY updated_at DESC").all();
  const out = {};
  for (const row of res?.results || []) {
    if (row.key === "custom_llm_tunnel" || row.key === "tunnel_auth") continue; // secrets/URLs stay server-private
    try { out[row.key] = JSON.parse(row.value_json); } catch { /* ignore malformed */ }
  }
  return out;
}

export async function upsertProviderMetadata(db, { provider_id, label, default_model = "", config = {}, last_tested_at = null, last_ok = null }) {
  if (!db || !provider_id) return false;
  await ensureSchema(db);
  await db
    .prepare(`INSERT INTO vf_provider_catalog (provider_id, label, default_model, config_json, last_tested_at, last_ok)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET
        label = excluded.label,
        default_model = excluded.default_model,
        config_json = excluded.config_json,
        last_tested_at = COALESCE(excluded.last_tested_at, vf_provider_catalog.last_tested_at),
        last_ok = COALESCE(excluded.last_ok, vf_provider_catalog.last_ok)`)
    .bind(
      String(provider_id),
      String(label || provider_id),
      String(default_model || ""),
      JSON.stringify(config || {}),
      last_tested_at,
      last_ok === null ? null : (last_ok ? 1 : 0),
    )
    .run();
  return true;
}

export async function listProviderMetadata(db) {
  if (!db) return [];
  await ensureSchema(db);
  const res = await db.prepare("SELECT provider_id, label, default_model, config_json, last_tested_at, last_ok FROM vf_provider_catalog ORDER BY provider_id ASC").all();
  return (res?.results || []).map((r) => ({
    provider_id: r.provider_id,
    label: r.label,
    default_model: r.default_model,
    config: (() => { try { return JSON.parse(r.config_json || "{}"); } catch { return {}; } })(),
    last_tested_at: r.last_tested_at || null,
    last_ok: r.last_ok === null ? null : Boolean(r.last_ok),
  }));
}

export async function saveTaskToCatalog(db, result) {
  if (!db || !result?.task_spec) return null;
  await ensureSchema(db);
  const spec = result.task_spec;
  const audit = result.audit || {};
  const now = new Date().toISOString();
  const repoLabel = String(audit.repository?.label || "repository");
  const taskId = String(spec.task_id || "TASK-1");
  const id = `${repoLabel}:${taskId}:${spec.title || "task"}`.toLowerCase().replace(/[^a-z0-9:_-]+/g, "-").slice(0, 120);
  await db
    .prepare(`INSERT INTO vf_catalog
      (id, task_id, repo_label, title, category, difficulty, provider, model, status, quality_score, static_quality_pct, executed, target_modules_json, bundle_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        provider = excluded.provider,
        model = excluded.model,
        status = excluded.status,
        quality_score = excluded.quality_score,
        static_quality_pct = excluded.static_quality_pct,
        executed = excluded.executed,
        bundle_json = excluded.bundle_json,
        created_at = excluded.created_at`)
    .bind(
      id,
      taskId,
      repoLabel,
      String(spec.title || "Untitled Task"),
      String(spec.category || "feature"),
      String(spec.difficulty || "medium"),
      String(audit.provider || "unknown"),
      String(audit.model || ""),
      String(audit.status || "STATIC_CHECKS_PASSED"),
      Number(audit.quality_score ?? 0),
      Number(audit.static_quality_pct ?? 100),
      audit.executed ? 1 : 0,
      JSON.stringify(spec.target_modules || []),
      JSON.stringify(result),
      now,
    )
    .run();
  return id;
}

export async function listTaskCatalog(db, limit = 25) {
  if (!db) return [];
  await ensureSchema(db);
  const lim = Math.max(1, Math.min(100, Number(limit) || 25));
  const res = await db
    .prepare("SELECT id, task_id, repo_label, title, category, difficulty, provider, model, status, quality_score, static_quality_pct, executed, target_modules_json, created_at FROM vf_catalog ORDER BY created_at DESC LIMIT ?")
    .bind(lim)
    .all();
  return (res?.results || []).map((r) => ({
    id: r.id,
    task_id: r.task_id,
    repo_label: r.repo_label,
    title: r.title,
    category: r.category,
    difficulty: r.difficulty,
    provider: r.provider,
    model: r.model,
    status: r.status,
    quality_score: r.quality_score,
    static_quality_pct: r.static_quality_pct,
    executed: Boolean(r.executed),
    target_modules: (() => { try { return JSON.parse(r.target_modules_json || "[]"); } catch { return []; } })(),
    created_at: r.created_at,
  }));
}

export async function getTaskFromCatalog(db, id) {
  if (!db || !id) return null;
  await ensureSchema(db);
  const row = await db.prepare("SELECT bundle_json FROM vf_catalog WHERE id = ?").bind(String(id)).first();
  if (!row) return null;
  try { return JSON.parse(row.bundle_json); } catch { return null; }
}

export async function deleteTaskFromCatalog(db, id) {
  if (!db || !id) return false;
  await ensureSchema(db);
  await db.prepare("DELETE FROM vf_catalog WHERE id = ?").bind(String(id)).run();
  return true;
}

export async function saveEvalRun(db, ev) {
  if (!db || !ev) return false;
  await ensureSchema(db);
  const now = new Date().toISOString();
  await db
    .prepare(`INSERT INTO vf_eval_runs
      (task_id, title, models_tested, passed_count, pass_rate, executed, leaderboard_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      String(ev.task_id || ""),
      String(ev.title || ""),
      Number(ev.models_tested || 0),
      Number(ev.passed_count || 0),
      Number(ev.pass_rate || 0),
      ev.executed ? 1 : 0,
      JSON.stringify(ev.leaderboard || []),
      now,
    )
    .run();
  return true;
}

export async function listEvalRuns(db, limit = 15) {
  if (!db) return [];
  await ensureSchema(db);
  const lim = Math.max(1, Math.min(50, Number(limit) || 15));
  const res = await db
    .prepare("SELECT id, task_id, title, models_tested, passed_count, pass_rate, executed, leaderboard_json, created_at FROM vf_eval_runs ORDER BY id DESC LIMIT ?")
    .bind(lim)
    .all();
  return (res?.results || []).map((r) => ({
    id: r.id,
    task_id: r.task_id,
    title: r.title,
    models_tested: r.models_tested,
    passed_count: r.passed_count,
    pass_rate: r.pass_rate,
    executed: Boolean(r.executed),
    leaderboard: (() => { try { return JSON.parse(r.leaderboard_json || "[]"); } catch { return []; } })(),
    created_at: r.created_at,
  }));
}
