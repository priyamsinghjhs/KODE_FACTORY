import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.js";
import { runBatchFactory } from "../src/factory.js";
import { createClient, createResilientClient } from "../src/llm.js";
import { runPipeline } from "../src/pipeline.js";
import { verifyTaskInSandbox } from "../src/sandbox.js";
import { openZipSource } from "../src/sources.js";
import { buildZip, fakeAi, noSleep } from "./helpers.js";

const JS_REPO = {
  "package.json": JSON.stringify({ name: "sample-math", type: "module", scripts: { test: "node --test" } }, null, 2),
  "src/math.js": "export function add(a, b) {\n  return a + b;\n}\n",
  "test/math.test.js": "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from '../src/math.js';\n\ntest('add works', () => { assert.equal(add(2, 3), 5); });\n",
};

test("builtin-agent: generates task, F2P tests, and patch with 0 external LLM calls and passes real F2P/P2P sandbox", async () => {
  const client = createClient({}, { provider: "builtin-agent", sleep: noSleep });
  const source = openZipSource(await buildZip(JS_REPO));
  const result = await runPipeline({
    client,
    source,
    feature: "Add a clamp helper to src/math.js",
    verify: verifyTaskInSandbox,
  });

  assert.equal(result.audit.provider, "builtin-agent");
  assert.equal(result.audit.model, "veriforge-builtin-ast-v1");
  assert.equal(result.audit.executed, true);
  assert.equal(result.audit.status, "VERIFIED_PASS");
  assert.equal(result.audit.quality_score, 100);
  assert.equal(result.audit.verification.verdict, "VERIFIED_F2P_P2P");
  assert.match(result.reference_patch, /export function clampValue/);
});

test("builtin-agent: runs autonomous batch factory with diverse categories and JSONL output", async () => {
  const client = createClient({}, { provider: "builtin-agent", sleep: noSleep });
  const source = openZipSource(await buildZip(JS_REPO));
  const batch = await runBatchFactory({ client, source, count: 3, verify: verifyTaskInSandbox });

  assert.equal(batch.tasks.length, 3);
  assert.equal(batch.suite_metrics.verified_pass, 3);
  assert.equal(batch.suite_metrics.avg_quality_score, 100);
  assert.equal(batch.jsonl.split("\n").length, 3);
});

test("resilient: falls back to builtin-agent when enabled and Workers AI or Tunnel fails", async () => {
  const quotaErr = () => new Error("4006: daily free allocation exhausted");
  const ai = fakeAi({ locator: quotaErr, architect: quotaErr, qa_author: quotaErr, ref_swe: quotaErr, repair: quotaErr });
  const client = createResilientClient({ AI: ai, BUILTIN_AGENT_FALLBACK: "1" }, { sleep: noSleep });
  const source = openZipSource(await buildZip(JS_REPO));
  const result = await runPipeline({ client, source, feature: "Add safe divide helper to src/math.js" });

  assert.equal(result.audit.provider, "builtin-agent");
  assert.equal(result.audit.status, "STATIC_CHECKS_PASSED");
  assert.match(result.audit.warnings.join(" "), /Built-in Deterministic AI Agent/);

  // Explicit custom tunnel offline (530) with builtinFallback also falls back smoothly
  const deadFetch = async () => new Response("error 1033", { status: 530 });
  const tunnelClient = createResilientClient(
    { CUSTOM_LLM_BASE_URL: "https://dead.trycloudflare.com/v1" },
    { provider: "custom", builtinFallback: true, fetchImpl: deadFetch, sleep: noSleep },
  );
  const spec = await tunnelClient.completeJson({
    role: "architect",
    system: "You design one realistic task.",
    user: 'Feature request:\nAdd clamp helper\n\n<<<FILE path="src/math.js" mode="full">>>\nexport function add(a,b){return a+b;}\n<<<END FILE>>>',
  });
  assert.equal(spec.task_id, "TASK-1");
  assert.equal(tunnelClient.activeProvider, "builtin-agent");
});

test("worker: /api/browser/prepare, /api/browser/finalize, browser-webgpu models, and builtinFallback NDJSON flow", async () => {
  const zip = await buildZip(JS_REPO);

  // 1. /api/models returns curated WebGPU open-source models
  const modelsRes = await (await worker.fetch(new Request("https://x.test/api/models", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "browser-webgpu" }),
  }), {}, {})).json();
  assert.equal(modelsRes.ok, true);
  assert.ok(modelsRes.models.some((m) => /Qwen2\.5-Coder/i.test(m)));

  // 2. /api/browser/prepare packs repo context on the Worker safely
  const fd = new FormData();
  fd.append("feature", "Add clampValue helper");
  fd.append("consent", "1");
  fd.append("file", new Blob([zip], { type: "application/zip" }), "math.zip");
  const prep = await (await worker.fetch(new Request("https://x.test/api/browser/prepare", { method: "POST", body: fd }), {}, {})).json();
  assert.equal(prep.ok, true);
  assert.ok(prep.repoFiles["src/math.js"]);
  assert.match(prep.packedText, /<<<FILE src\/math\.js/);

  // 3. /api/browser/finalize validates browser-generated output using Worker static checks
  const fin = await (await worker.fetch(new Request("https://x.test/api/browser/finalize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      spec: {
        task_id: "TASK-1",
        title: "Add clampValue",
        category: "feature",
        problem_statement: "Add clampValue in src/math.js",
        target_modules: ["src/math.js"],
        acceptance_criteria: [{ cid: "AC-1", description: "clamps value" }],
      },
      tests: {
        "test/clamp.test.js": "// AC-1\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clampValue } from '../src/math.js';\ntest('AC-1', () => { assert.equal(clampValue(15, 0, 10), 10); });\n",
      },
      solution: {
        "src/math.js": {
          edits: [{
            find: "export function add(a, b) {\n  return a + b;\n}",
            replace: "export function add(a, b) {\n  return a + b;\n}\nexport function clampValue(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }",
          }],
        },
      },
      repoFiles: prep.repoFiles,
      source: prep.source,
      model: "Qwen2.5-Coder-1.5B-Instruct-q4f16_1-MLC",
    }),
  }), {}, {})).json();
  assert.equal(fin.ok, true);
  assert.equal(fin.result.audit.provider, "browser-webgpu");
  assert.equal(fin.result.audit.status, "STATIC_CHECKS_PASSED");
  assert.match(fin.result.reference_patch, /^\+export function clampValue/m);

  // 4. /api/generate with builtinFallback=1 completes even when no AI binding exists
  const genFd = new FormData();
  genFd.append("feature", "Add clamp helper to src/math.js");
  genFd.append("consent", "1");
  genFd.append("builtinFallback", "1");
  genFd.append("file", new Blob([zip], { type: "application/zip" }), "math.zip");
  const ctx = { pending: [], waitUntil: (p) => ctx.pending.push(p) };
  const genRes = await worker.fetch(new Request("https://x.test/api/generate", { method: "POST", body: genFd }), {}, ctx);
  assert.equal(genRes.status, 200);
  const lines = (await genRes.text()).trim().split("\n").map((l) => JSON.parse(l));
  await Promise.all(ctx.pending);
  const last = lines.at(-1);
  assert.equal(last.type, "result");
  assert.equal(last.result.audit.provider, "builtin-agent");
  assert.equal(last.result.audit.status, "STATIC_CHECKS_PASSED");
});

test("builtin-agent: aligns Python clamp_value symbol across architect/qa_author/ref_swe and places helper before __main__", async () => {
  const pyRepo = {
    "skills/precision-prevention-screening/scripts/evaluate_safeguards.py":
      "def wilson(k, n):\n    return k / n\n\nif __name__ == \"__main__\":\n    wilson(1, 2)\n",
    "README.md": "# Screening Skill\n",
  };
  const client = createClient({}, { provider: "builtin-agent", sleep: noSleep });
  const source = openZipSource(await buildZip(pyRepo));
  const result = await runPipeline({
    client,
    source,
    feature: "Add range clamp helper in evaluate_safeguards",
  });
  assert.equal(result.task_spec.target_modules[0], "skills/precision-prevention-screening/scripts/evaluate_safeguards.py");
  assert.match(result.task_spec.problem_statement, /clamp_value/);
  const patchedPy = result.reference_solution["skills/precision-prevention-screening/scripts/evaluate_safeguards.py"];
  assert.match(patchedPy, /\n\ndef clamp_value\(/);
  assert.ok(patchedPy.indexOf("def clamp_value(") < patchedPy.indexOf('if __name__ == "__main__":'));
  const pyTest = Object.values(result.tests)[0];
  assert.match(pyTest, /from evaluate_safeguards import clamp_value/);
  assert.ok(!/precision-prevention-screening\.scripts/.test(pyTest), "must not emit invalid hyphenated Python package import");
});

test("pipeline: iterative parallel optimizer iterates until quality_score reaches >= 95 with real F2P/P2P sandbox", async () => {
  let sweCalls = 0;
  let repairCalls = 0;
  const ai = {
    async run(_model, params) {
      const sys = params.messages[0].content;
      let val;
      if (/design one realistic/i.test(sys)) {
        val = {
          task_id: "TASK-OPT",
          title: "Add clamp helper",
          category: "feature",
          problem_statement: "Export clamp(v, lo, hi) in src/math.js.",
          target_modules: ["src/math.js"],
          acceptance_criteria: [{ cid: "AC-1", description: "clamps value" }],
        };
      } else if (/runnable automated tests/i.test(sys)) {
        val = {
          files: {
            "test/clamp.test.js": "// AC-1\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clamp } from '../src/math.js';\ntest('AC-1', () => { assert.equal(clamp(15, 0, 10), 10); });\n",
          },
        };
      } else if (/minimal reference implementation/i.test(sys)) {
        sweCalls++;
        // Both initial parallel candidates initially return buggy clamp (fails sandbox F2P -> score 60/100)
        val = {
          files: { "src/math.js": { content: "export function add(a, b) { return a + b; }\nexport function clamp(v) { return v; }\n" } },
        };
      } else if (/fix problems/i.test(sys)) {
        repairCalls++;
        // On parallel candidate #2 of repair, produce the real working fix -> 100/100 VERIFIED_PASS!
        const works = repairCalls >= 2;
        val = {
          solution: {
            "src/math.js": {
              content: works
                ? "export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }\n"
                : "export function add(a, b) { return a + b; }\nexport function clamp(v) { return v; }\n",
            },
          },
        };
      } else {
        val = { files: [] };
      }
      return { response: JSON.stringify(val), usage: { prompt_tokens: 20, completion_tokens: 20 } };
    },
  };

  const client = createClient({ AI: ai }, { sleep: noSleep });
  const source = openZipSource(await buildZip(JS_REPO));
  const result = await runPipeline({
    client,
    source,
    feature: "Add clamp",
    verify: verifyTaskInSandbox,
    limits: { optimizeQuality: true, targetQuality: 95, maxIterations: 3, parallelCandidates: 2 },
  });

  assert.ok(sweCalls === 2, `expected 2 parallel ref_swe candidates, got ${sweCalls}`);
  assert.ok(repairCalls >= 2, `expected parallel repair candidates, got ${repairCalls}`);
  assert.ok(result.audit.quality_score >= 95, `expected >= 95, got ${result.audit.quality_score}`);
  assert.equal(result.audit.quality_score, 100);
  assert.equal(result.audit.status, "VERIFIED_PASS");
  assert.equal(result.audit.optimization.enabled, true);
  assert.equal(result.audit.optimization.target_quality, 95);
  assert.ok(result.audit.optimization.history.length >= 2);
});

test("custom + worker: auto-picks installed 3b model over default 7b placeholder, browser finalize scores 100/100, and /api/repair works", async () => {
  const f = async (url, init = {}) => {
    if (String(url).includes("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder:3b" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ modelUsed: body.model }) } }] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  const notes = [];
  const client = createClient({ CUSTOM_LLM_BASE_URL: "https://t.trycloudflare.com/v1" }, { provider: "custom", model: "qwen2.5-coder:7b", fetchImpl: f, notes, sleep: noSleep });
  const reply = await client.completeJson({ role: "architect", system: "design one realistic task", user: "hi" });
  assert.equal(reply.modelUsed, "qwen2.5-coder:3b");
  assert.match(notes.join(" "), /qwen2\.5-coder:3b/);

  const fin = await (await worker.fetch(new Request("https://x.test/api/browser/finalize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      spec: {
        task_id: "TASK-1", title: "Add clamp_value", category: "feature",
        problem_statement: "clamp", target_modules: ["src/math.js"],
        acceptance_criteria: [{ cid: "AC-1", description: "clamps" }],
      },
      tests: { "test/clamp.test.js": "// AC-1\nimport assert from 'node:assert/strict';\nimport { clamp_value } from '../src/math.js';\nassert.equal(clamp_value(1,0,2),1);\n" },
      solution: { "src/math.js": { content: "export function clamp_value(v,a,b){return v;}\n" } },
      repoFiles: { "src/math.js": "export const x = 1;\n" },
      provider: "builtin-agent",
      model: "veriforge-builtin-ast-v1",
      browserVerification: {
        executed: true, f2p_failed_before_patch: true, f2p_passed_after_patch: true, p2p_passed_after_patch: true, runner: "pyodide-wasm", ms: 42,
      },
    }),
  }), {}, {})).json();
  assert.equal(fin.ok, true);
  assert.equal(fin.result.audit.executed, true);
  assert.equal(fin.result.audit.quality_score, 100);
  assert.equal(fin.result.audit.status, "VERIFIED_PASS");

  const rep = await (await worker.fetch(new Request("https://x.test/api/repair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      spec: { task_id: "T-1", title: "Clamp", problem_statement: "clamp", target_modules: ["src/math.js"], acceptance_criteria: [{ cid: "AC-1", description: "works" }] },
      tests: { "test/t.js": "assert.equal(1,1);" },
      solution: { "src/math.js": "export const x = 1;" },
      repoFiles: { "src/math.js": "export const x = 1;" },
      problems: ["No test mentions AC-1"],
      provider: "builtin-agent",
    }),
  }), {}, {})).json();
  assert.equal(rep.ok, true);
  assert.match(rep.tests["test/t.js"], /AC-1/);
});

test("factory & pipeline: emits progressive batch_item_result events and stops stalled repair loops early", async () => {
  const client = createClient({}, { provider: "builtin-agent", sleep: noSleep });
  const source = openZipSource(await buildZip(JS_REPO));
  const seen = [];
  const batch = await runBatchFactory({ client, source, count: 2, emit: (ev) => seen.push(ev) });
  const itemEvents = seen.filter((e) => e.type === "batch_item_result");
  assert.equal(itemEvents.length, 2);
  assert.equal(batch.tasks.length, 2);

  // Stalled repair score (5 -> 5) exits after 1 repair attempt rather than repeating 3 identical rounds
  let repairCount = 0;
  const badAi = {
    async run(_m, params) {
      const sys = params.messages[0].content;
      if (/design one realistic/i.test(sys)) {
        return { response: JSON.stringify({ task_id: "T1", title: "Bad", category: "feature", problem_statement: "p", target_modules: ["src/math.js"], acceptance_criteria: [{ cid: "AC-1", description: "a" }] }) };
      }
      if (/runnable automated tests/i.test(sys)) {
        return { response: JSON.stringify({ files: { "test/bad.test.js": "console.log('no assert');" } }) };
      }
      if (/minimal reference/i.test(sys)) {
        return { response: JSON.stringify({ files: { "src/math.js": { edits: [{ find: "MISSING_TEXT", replace: "X" }] } } }) };
      }
      repairCount++;
      return { response: JSON.stringify({}) };
    },
  };
  const stalled = await runPipeline({
    client: createClient({ AI: badAi }, { sleep: noSleep }),
    source: openZipSource(await buildZip(JS_REPO)),
    feature: "Add clamp",
    limits: { optimizeQuality: true, targetQuality: 95, maxIterations: 3, parallelCandidates: 1 },
  });
  assert.equal(repairCount, 1);
  assert.equal(stalled.audit.optimization.iterations_run, 1);
});

test("llm + eval: handles deprecated 5028 Workers AI models and auto-falls back to builtin-agent in leaderboard", async () => {
  const { evaluateTaskAcrossModels } = await import("../src/eval.js");
  // 5028 deprecated model error triggers fallback in chain cleanly
  const depAi = {
    calls: [],
    async run(model) {
      this.calls.push(model);
      if (model.includes("qwen3-30b") || model.includes("glm")) throw new Error("5028: deprecated on 2026-11-20");
      return { response: JSON.stringify({ ok: "gemma-active" }), usage: { prompt_tokens: 10, completion_tokens: 5 } };
    },
  };
  const depClient = createClient({ AI: depAi }, { sleep: noSleep });
  const r = await depClient.completeJson({ role: "architect", system: "design", user: "hi" });
  assert.equal(r.ok, "gemma-active");
  assert.ok(depAi.calls.includes("@cf/google/gemma-4-26b-a4b-it"));

  // Eval leaderboard recovers cleanly when Workers AI is out of quota & custom tunnel is 530 offline
  const deadQuotaAi = {
    async run(model) {
      if (model.includes("qwen3")) throw new Error("5028: model was deprecated on 2026-11-20");
      throw new Error("4006: daily free allocation exhausted");
    },
  };
  const deadTunnelFetch = async () => new Response("offline", { status: 530 });
  const ev = await evaluateTaskAcrossModels({
    env: { AI: deadQuotaAi, CUSTOM_LLM_BASE_URL: "https://dead-pc.trycloudflare.com/v1" },
    taskBundle: {
      task_spec: {
        task_id: "TASK-1", title: "Add clamp helper", category: "feature",
        problem_statement: "Export clampValue in src/math.js", target_modules: ["src/math.js"],
        acceptance_criteria: [{ cid: "AC-1", description: "clamps" }],
      },
      tests: {
        "test/clamp.test.js": "// AC-1\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clampValue } from '../src/math.js';\ntest('AC-1', () => { assert.equal(clampValue(15, 0, 10), 10); });\n",
      },
    },
    repoFiles: JS_REPO,
    fetchImpl: deadTunnelFetch,
    verify: verifyTaskInSandbox,
    sleep: noSleep,
  });
  assert.equal(ev.executed, true);
  assert.ok(ev.passed_count >= 1);
  assert.equal(ev.pass_rate, 100);
  const builtinRow = ev.leaderboard.find((row) => row.provider === "builtin-agent");
  assert.equal(builtinRow.status, "PASS");
  assert.ok(ev.leaderboard.some((row) => row.status === "UNAVAILABLE"));
});

test("builtin-agent: generates feature-specific requirements, target module, tests, and patch for revenue dashboard tab instead of boilerplate", async () => {
  const client = createClient({}, { provider: "builtin-agent", sleep: noSleep });

  // 1. TSX repo with a generic Table component AND a RevenueDashboard module: must target RevenueDashboard, not table.tsx
  const tsxRepo = {
    "cloudflare/src/components/ui/table.tsx": "export function Table() { return null; }\nexport function THead() { return null; }\nexport function TH() { return null; }\nexport function TD() { return null; }\n",
    "cloudflare/src/pages/RevenueDashboard.tsx": "export function RevenueDashboard() {\n  return { dashboards: [] };\n}\n",
  };
  const uiFeature = "Add the tab to gather the stats of all the dashboards showing the leakage of all the revenue";
  const uiRes = await runPipeline({ client, source: openZipSource(await buildZip(tsxRepo)), feature: uiFeature });

  assert.equal(uiRes.task_spec.title, uiFeature);
  assert.equal(uiRes.task_spec.target_modules[0], "cloudflare/src/pages/RevenueDashboard.tsx");
  assert.doesNotMatch(uiRes.task_spec.problem_statement, /validateTabGather/);
  assert.match(uiRes.task_spec.problem_statement, /gatherRevenueLeakageStats/);
  assert.match(uiRes.task_spec.problem_statement, /REVENUE_LEAKAGE_TAB/);
  assert.equal(uiRes.task_spec.acceptance_criteria.length, 4);
  assert.ok(uiRes.task_spec.acceptance_criteria.every((c) => !/computes expected valid outputs/i.test(c.description)));
  assert.equal(uiRes.audit.status, "STATIC_CHECKS_PASSED");
  assert.equal(uiRes.audit.warnings.length, 0);

  // 2. Real Node.js execution verification (F2P + P2P -> 100/100 VERIFIED_PASS) on revenue dashboard module
  const jsDashRepo = {
    "package.json": JSON.stringify({ name: "dash-app", type: "module", scripts: { test: "node --test" } }, null, 2),
    "src/components/ui/table.js": "export function Table() {}\nexport function THead() {}\n",
    "src/dashboards/revenue.js": "export function getDashboards() {\n  return [{ name: 'Billing', expectedRevenue: 100, collectedRevenue: 90 }];\n}\n",
    "test/revenue.test.js": "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { getDashboards } from '../src/dashboards/revenue.js';\ntest('existing dashboards', () => { assert.equal(getDashboards().length, 1); });\n",
  };
  const execRes = await runPipeline({
    client,
    source: openZipSource(await buildZip(jsDashRepo)),
    feature: uiFeature,
    verify: verifyTaskInSandbox,
  });
  assert.equal(execRes.task_spec.target_modules[0], "src/dashboards/revenue.js");
  assert.equal(execRes.audit.status, "VERIFIED_PASS");
  assert.equal(execRes.audit.quality_score, 100);
  assert.match(execRes.reference_patch, /gatherRevenueLeakageStats/);
  assert.match(execRes.reference_patch, /REVENUE_LEAKAGE_TAB/);

  // 3. Different feature types yield distinct acceptance criteria (never identical boilerplate)
  const filterRes = await runPipeline({
    client,
    source: openZipSource(await buildZip(JS_REPO)),
    feature: "Add search filter helper for dashboard items",
  });
  assert.equal(filterRes.task_spec.acceptance_criteria.length, 4);
  assert.notDeepEqual(
    filterRes.task_spec.acceptance_criteria.map((c) => c.description),
    uiRes.task_spec.acceptance_criteria.map((c) => c.description),
  );
});


