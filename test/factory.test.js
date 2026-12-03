import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { evaluateTaskAcrossModels } from "../src/eval.js";
import { deduplicateIdeas, discoverTasks, runBatchFactory } from "../src/factory.js";
import worker from "../src/index.js";
import { createClient } from "../src/llm.js";
import { runPipeline } from "../src/pipeline.js";
import { startLocalBridge, verifyTaskInSandbox } from "../src/sandbox.js";
import { openZipSource } from "../src/sources.js";
import { assertionDiagnostics, computeQualityScore, importGroundingDiagnostics } from "../src/validate.js";
import { buildZip, fakeAi, noSleep } from "./helpers.js";

const JS_REPO = {
  "package.json": JSON.stringify({ name: "sample", type: "module" }),
  "src/math.js": "export function add(a, b) { return a + b; }\n",
  "test/existing.test.js": "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from '../src/math.js';\ntest('add works', () => { assert.equal(add(2, 3), 5); });\n",
};

test("validate: assertionDiagnostics, importGroundingDiagnostics, and computeQualityScore", () => {
  const empty = assertionDiagnostics({ "test/a.py": "def test_stub():\n    pass\n" });
  assert.equal(empty.missing.length, 1);

  const trivial = assertionDiagnostics({ "test/a.py": "def test_t():\n    assert True\n" });
  assert.equal(trivial.missing.length, 0);
  assert.equal(trivial.trivial.length, 1);

  const good = assertionDiagnostics({ "test/a.js": "import assert from 'node:assert/strict';\nassert.equal(1 + 1, 2);\n" });
  assert.equal(good.missing.length, 0);
  assert.equal(good.trivial.length, 0);

  const ungrounded = importGroundingDiagnostics(
    { "test/a.test.js": "import { nope } from '../src/ghost.js';\n" },
    ["src/math.js"],
    {},
  );
  assert.equal(ungrounded.length, 1);
  assert.match(ungrounded[0], /ghost\.js/);

  const staticOnly = computeQualityScore({ coverage: { covered: ["AC-1"], missing: [] } });
  assert.equal(staticOnly.score, 60);
  const verified = computeQualityScore({
    coverage: { covered: ["AC-1"], missing: [] },
    verification: { executed: true, f2p_failed_before_patch: true, f2p_passed_after_patch: true, p2p_passed_after_patch: true },
  });
  assert.equal(verified.score, 100);
});

test("sandbox: executes real Node.js Fail-to-Pass and Pass-to-Pass verification", async () => {
  const newTests = {
    "test/clamp.test.js": "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clamp } from '../src/math.js';\ntest('clamp', () => { assert.equal(clamp(15, 0, 10), 10); });\n",
  };
  const goodSolution = {
    "src/math.js": "export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }\n",
  };

  // 1. Real passing F2P + P2P
  const okRes = await verifyTaskInSandbox({
    files: JS_REPO,
    tests: newTests,
    solution: goodSolution,
    existingTestPaths: ["test/existing.test.js"],
  });
  assert.equal(okRes.executed, true);
  assert.equal(okRes.verdict, "VERIFIED_F2P_P2P");
  assert.equal(okRes.f2p_failed_before_patch, true);
  assert.equal(okRes.f2p_passed_after_patch, true);
  assert.equal(okRes.p2p_passed_after_patch, true);

  // 2. Trivial test that passes BEFORE applying the patch fails F2P
  const trivialRes = await verifyTaskInSandbox({
    files: JS_REPO,
    tests: { "test/trivial.test.js": "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('always passes', () => { assert.equal(1, 1); });\n" },
    solution: goodSolution,
  });
  assert.equal(trivialRes.f2p_failed_before_patch, false);
  assert.equal(trivialRes.verdict, "FAILED_VERIFICATION");

  // 3. Patch that breaks existing tests fails P2P
  const breakingRes = await verifyTaskInSandbox({
    files: JS_REPO,
    tests: newTests,
    solution: { "src/math.js": "export function add(a, b) { return a - b; }\nexport function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }\n" },
    existingTestPaths: ["test/existing.test.js"],
  });
  assert.equal(breakingRes.f2p_passed_after_patch, true);
  assert.equal(breakingRes.p2p_passed_after_patch, false);
  assert.equal(breakingRes.verdict, "FAILED_VERIFICATION");
});

test("sandbox: local HTTP bridge enforces Bearer auth on /veriforge/verify and proxies Ollama /v1/*", async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen2.5-coder:7b" }], proxiedPath: req.url }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;
  const bridge = await startLocalBridge({ ollamaUrl: `http://127.0.0.1:${upPort}`, token: "bridge-tok", port: 0 });

  try {
    const health = await (await fetch(`${bridge.url}/veriforge/health`)).json();
    assert.equal(health.sandbox, true);

    const proxied = await (await fetch(`${bridge.url}/v1/models`)).json();
    assert.equal(proxied.proxiedPath, "/v1/models");

    const unauth = await fetch(`${bridge.url}/veriforge/verify`, { method: "POST", body: "{}" });
    assert.equal(unauth.status, 401);

    const verified = await (await fetch(`${bridge.url}/veriforge/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer bridge-tok" },
      body: JSON.stringify({
        files: JS_REPO,
        tests: { "test/clamp.test.js": "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clamp } from '../src/math.js';\ntest('clamp', () => { assert.equal(clamp(15, 0, 10), 10); });\n" },
        solution: { "src/math.js": "export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }\n" },
        existingTestPaths: ["test/existing.test.js"],
      }),
    })).json();
    assert.equal(verified.verdict, "VERIFIED_F2P_P2P");
  } finally {
    await bridge.close();
    await new Promise((r) => upstream.close(() => r()));
  }
});

test("pipeline: execution-guided repair fixes a failing patch and promotes status to VERIFIED_PASS", async () => {
  const ai = fakeAi({
    architect: () => ({
      task_id: "TASK-JS-1",
      title: "Add clamp",
      category: "feature",
      problem_statement: "Add clamp(v, lo, hi) to src/math.js.",
      target_modules: ["src/math.js"],
      acceptance_criteria: [{ cid: "AC-1", description: "clamp returns bounded value" }],
    }),
    qa_author: () => ({
      files: {
        "test/clamp.test.js": "// AC-1\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clamp } from '../src/math.js';\ntest('AC-1 clamp', () => { assert.equal(clamp(15, 0, 10), 10); });\n",
      },
    }),
    // First attempt returns buggy implementation (returns v instead of clamping)
    ref_swe: () => ({
      files: { "src/math.js": { content: "export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return v; }\n" } },
    }),
    // Repair sees real sandbox stderr and fixes clamp
    repair: () => ({
      solution: { "src/math.js": { content: "export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }\n" } },
    }),
  });

  const client = createClient({ AI: ai }, { sleep: noSleep });
  const source = openZipSource(await buildZip(JS_REPO));
  const result = await runPipeline({ client, source, feature: "Add clamp", verify: verifyTaskInSandbox });

  assert.equal(result.audit.status, "VERIFIED_PASS");
  assert.equal(result.audit.executed, true);
  assert.equal(result.audit.quality_score, 100);
  assert.equal(result.audit.repair_rounds_used, 1);
  assert.equal(result.audit.orchestrator, "@langchain/langgraph");
  assert.match(ai.calls.find((c) => c.role === "repair").params.messages[1].content, /Sandbox verification failed/);
});

test("factory: deduplicates ideas, discovers diverse tasks, and runs batch factory with JSONL export", async () => {
  const deduped = deduplicateIdeas([
    { title: "Add clamp helper to math", category: "feature", difficulty: "easy", target_modules: ["src/math.js"], prompt: "Implement clamp helper in src/math.js" },
    { title: "Add clamp helper to math module", category: "feature", difficulty: "easy", target_modules: ["src/math.js"], prompt: "Implement clamp helper in src/math.js" },
    { title: "Guard divide against zero", category: "bugfix_hardening", difficulty: "medium", target_modules: ["src/div.js"], prompt: "Throw RangeError on zero divisor" },
  ], 5);
  assert.equal(deduped.length, 2);

  let archCount = 0;
  const ai = {
    calls: [],
    async run(model, params) {
      const sys = params.messages[0].content;
      const usr = params.messages[1].content;
      let val;
      if (/coding benchmarks/i.test(sys)) {
        val = {
          tasks: [
            { title: "Add clamp helper", category: "feature", difficulty: "easy", target_modules: ["src/math.js"], prompt: "Add clamp to src/math.js" },
            { title: "Harden subtraction overflow", category: "edge_case", difficulty: "hard", target_modules: ["src/math.js"], prompt: "Validate finite numbers in sub" },
          ],
        };
      } else if (/design one realistic/i.test(sys)) {
        archCount++;
        const isSecond = usr.includes("Harden subtraction");
        val = {
          task_id: `TASK-${archCount}`,
          title: isSecond ? "Validate finite numbers in sub" : "Add clamp helper",
          category: isSecond ? "edge_case" : "feature",
          problem_statement: isSecond ? "Add sub(a, b) rejecting NaN." : "Add clamp(v, lo, hi).",
          target_modules: ["src/math.js"],
          acceptance_criteria: [{ cid: "AC-1", description: "works correctly" }],
        };
      } else if (/runnable automated tests/i.test(sys)) {
        const isSecond = usr.includes("TASK-2");
        val = {
          files: isSecond
            ? { "test/sub.test.js": "// AC-1\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { sub } from '../src/math.js';\ntest('AC-1', () => { assert.throws(() => sub(NaN, 1)); });\n" }
            : { "test/clamp.test.js": "// AC-1\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clamp } from '../src/math.js';\ntest('AC-1', () => { assert.equal(clamp(15, 0, 10), 10); });\n" },
        };
      } else {
        const isSecond = usr.includes("TASK-2");
        val = {
          files: {
            "src/math.js": {
              content: isSecond
                ? "export function add(a, b) { return a + b; }\nexport function sub(a, b) { if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError('bad'); return a - b; }\n"
                : "export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }\n",
            },
          },
        };
      }
      return { response: JSON.stringify(val), usage: { prompt_tokens: 20, completion_tokens: 15 } };
    },
  };

  const client = createClient({ AI: ai }, { sleep: noSleep });
  const source = openZipSource(await buildZip(JS_REPO));
  const ideas = await discoverTasks({ client, source, count: 2 });
  assert.equal(ideas.length, 2);

  const batch = await runBatchFactory({ client, source, count: 2, verify: verifyTaskInSandbox });
  assert.equal(batch.tasks.length, 2);
  assert.equal(batch.suite_metrics.verified_pass, 2);
  assert.equal(batch.suite_metrics.avg_quality_score, 100);
  assert.equal(batch.suite_metrics.orchestrator, "@langchain/langgraph");
  assert.ok(batch.tasks.every((t) => t.audit.orchestrator === "@langchain/langgraph" && ["all-files-fit", "seed+heuristic"].includes(t.audit.repository.locator)));
  assert.deepEqual(batch.suite_metrics.difficulties, { easy: 1, hard: 1 });
  assert.equal(batch.jsonl.split("\n").length, 2);
});

test("eval: benchmarks candidate models without leaking tests or reference patch", async () => {
  const promptsSeen = [];
  const ai = {
    async run(model, params) {
      promptsSeen.push(params.messages[1].content);
      const broken = model.includes("qwen3");
      const code = broken
        ? "export function add(a, b) { return a + b; }\nexport function clamp(v) { return v; }\n"
        : "export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.max(lo, Math.min(v, hi)); }\n";
      return {
        response: JSON.stringify({ files: { "src/math.js": { content: code } } }),
        usage: { prompt_tokens: 30, completion_tokens: 20 },
      };
    },
  };

  const taskBundle = {
    task_spec: {
      task_id: "TASK-1",
      title: "Add clamp",
      category: "feature",
      problem_statement: "Implement clamp(v, lo, hi) in src/math.js.",
      target_modules: ["src/math.js"],
      acceptance_criteria: [{ cid: "AC-1", description: "clamps value" }],
    },
    tests: {
      "test/clamp.test.js": "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { clamp } from '../src/math.js';\ntest('AC-1', () => { assert.equal(clamp(15, 0, 10), 10); });\n",
    },
    reference_patch: "SECRET_REFERENCE_MARKER",
  };

  const ev = await evaluateTaskAcrossModels({
    env: { AI: ai },
    taskBundle,
    repoFiles: JS_REPO,
    candidates: [
      { provider: "workers-ai", model: "@cf/zai-org/glm-4.7-flash" },
      { provider: "workers-ai", model: "@cf/qwen/qwen3-30b-a3b-fp8" },
    ],
    verify: verifyTaskInSandbox,
    sleep: noSleep,
  });

  // Ensure candidate models NEVER saw tests or reference patch
  for (const p of promptsSeen) {
    assert.ok(!p.includes("SECRET_REFERENCE_MARKER"));
    assert.ok(!p.includes("clamp(15, 0, 10)"));
    assert.ok(!p.includes("test/existing.test.js"));
  }
  assert.equal(ev.executed, true);
  assert.equal(ev.models_tested, 2);
  assert.equal(ev.passed_count, 1);
  assert.equal(ev.pass_rate, 50);
  assert.equal(ev.leaderboard[0].model, "@cf/zai-org/glm-4.7-flash");
  assert.equal(ev.leaderboard[0].status, "PASS");
  assert.equal(ev.leaderboard[1].status, "FAIL");
});

test("worker: /api/batch and /api/evaluate work end-to-end via worker.fetch", async () => {
  const ai = fakeAi();
  const env = { AI: ai };
  const zip = await buildZip(JS_REPO);

  const evalFd = new FormData();
  evalFd.append("consent", "1");
  evalFd.append("file", new Blob([zip], { type: "application/zip" }), "repo.zip");
  evalFd.append("task_bundle", JSON.stringify({
    task_spec: {
      task_id: "T-1", title: "Clamp", category: "feature", problem_statement: "Clamp.",
      target_modules: ["src/math.js"], acceptance_criteria: [{ cid: "AC-1", description: "works" }],
    },
    tests: { "test/c.test.js": "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n" },
  }));
  const ctx = { pending: [], waitUntil: (p) => ctx.pending.push(p) };
  const res = await worker.fetch(new Request("https://x.test/api/evaluate", { method: "POST", body: evalFd }), env, ctx);
  assert.equal(res.status, 200);
  const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  await Promise.all(ctx.pending);
  assert.equal(lines.at(-1).type, "eval_result");
  assert.equal(lines.at(-1).evaluation.models_tested, 4);
  assert.ok(lines.at(-1).evaluation.leaderboard.some((r) => r.provider === "builtin-agent"));
});
