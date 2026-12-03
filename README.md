# KODE_FACTORY on Cloudflare Workers (Innodata AI Hackathon — Track 1)

Give it a repository (such as [`colinhacks/zod`](https://github.com/colinhacks/zod)) and run the automated Coding Task Factory. It finds relevant TypeScript/JavaScript/Python modules, designs **5 substantively distinct feature-development tasks** (no bug fixes), writes requirements (`instruction.md`), acceptance tests (`vitest` / `node --test` / `pytest`), reference patches, and exports **Harbor 0.25.x** Docker packages (`task.toml`, `environment/Dockerfile`, `solution/`, `tests/fail_to_pass.json`, `tests/pass_to_pass.json`, `tests/test.sh`).

## Innodata AI Hackathon Track 1 (`colinhacks/zod` + Harbor `0.25.x`)

```bash
# 1. Clone baseline repository cleanly at a stable release commit
git clone https://github.com/colinhacks/zod.git ../zod
cd ../zod && pnpm install && pnpm build && pnpm test -- --run

# 2. Run automated 5-task Harbor 0.25.x factory + mutation validation locally
node ../veriforge-cloudflare/bin/kode-factory-zod.mjs --repo ../zod --out ./harbor-zod-tasks --count 5

# 3. Run Harbor validation matrix (Docker + harbor==0.25.* required)
harbor run -p ./harbor-zod-tasks/task-1-* -a nop -k 1 -o ./harbor-runs/nop --no-delete -y     # expected reward: 0.0
harbor run -p ./harbor-zod-tasks/task-1-* -a oracle -k 1 -o ./harbor-runs/oracle --no-delete -y # expected reward: 1.0
```

See [docs/TECHNICAL_EXPLANATION.md](docs/TECHNICAL_EXPLANATION.md) for architecture decisions, task variation strategy, and mutation testing details.

## Deploy Worker (about 5 minutes)

Requires **Node.js 20 or newer** (check with `node --version`; get the LTS from https://nodejs.org). Older Node fails with
`Cannot find module 'node:os'`.

```bash
cd veriforge-cloudflare
npm install
npx wrangler login
npx wrangler secret put APP_PASSWORD     # login for the whole app; username is "veriforge"
npx wrangler deploy                      # prints https://veriforge.<your-subdomain>.workers.dev
```

Or from the dashboard: **Workers & Pages > Create > Import a repository**, root directory
`veriforge-cloudflare`, deploy command `npx wrangler deploy`; then add `APP_PASSWORD` under
**Settings > Variables and Secrets**. The `AI` binding comes from `wrangler.toml`.

Then open the URL, sign in, click **Run model self-test** (a green check means the model works), and generate.

**Use the Workers Paid plan ($5/month) for real repositories.** Cloudflare's current limits:

| | Free | Paid |
|---|---|---|
| CPU time per request | **10 ms** | 30 s (default) |
| Subrequests per request | 50 | 10,000 |
| Memory | 128 MB | 128 MB |

Measured in Node (not workerd): a tiny repo takes 2-6 ms CPU per request, which might squeak under the free limit;
a 12,000-file / 19 MB ZIP takes ~220 ms; a 20,000-file GitHub repo ~75 ms. Over the limit Cloudflare returns
error 1102. Workers AI itself has a free allowance (10,000 Neurons/day) on both plans.

## How big repositories are handled

A model can only read about 100 KB of code at once, so the whole repo is never sent. Instead:

1. **ZIP:** only the file list is parsed; files are inflated one at a time, with a zip-bomb guard.
   **GitHub:** two API calls list every path and size; only the chosen files are fetched (not downloaded as an archive).
2. **Filter:** dependencies, build output, lockfiles, binaries and files over 200 KB are ignored.
3. **Locate:** files are ranked against your request by path (cheap on 20,000+ files), by contents for ZIPs, and a small
   model call picks the final ones. Small repos that fit skip this step entirely, saving quota.
4. **Pack:** the chosen files are fitted into the model's real context budget, best files whole first, then truncated heads
   plus symbol lists. Tested: no prompt ever exceeds the context window.
5. **Patch by edits:** for existing files the model returns `find`/`replace` edits instead of rewriting the file, so changing
   one function in a 5,000-line file costs a few hundred tokens. Edits that do not match exactly once are detected and repaired.

Limits: ZIP up to 25 MB (`MAX_ZIP_MB`; Workers have 128 MB of memory, so use the GitHub URL option beyond that),
12 files shown to the model, 40 GitHub requests per run, ZIP64 archives not supported.

## What "verified" means here (important)

Cloudflare Workers **cannot execute code**, so the generated tests are **not run**. The result status is
`STATIC_CHECKS_PASSED` or `NEEDS_REVIEW` and `audit.executed` is always `false`. Static checks cover:
every acceptance criterion appears in a test, paths are safe, edits apply cleanly, Python/JSON output is well-formed
(this catches output cut off by the token limit). Run the tests yourself before trusting a task. One automatic repair
round fixes problems found by the checks.

## Cost and the free allowance (10,000 Neurons/day)

Defaults, with Cloudflare's published rates (Neurons per million tokens, input / output) and context windows:

| Model | Neurons in / out | Context |
|---|---|---|
| `@cf/zai-org/glm-4.7-flash` (default) | 5,500 / 36,400 | 131k |
| `@cf/qwen/qwen3-30b-a3b-fp8` (fallback 1) | 4,625 / 30,475 | 32k |
| `@cf/google/gemma-4-26b-a4b-it` (fallback 2) | 9,091 / 27,273 | 256k |
| `@cf/qwen/qwen2.5-coder-32b-instruct` (the previous default) | 60,000 / 90,909 | 32k |

These models "reason" before answering, which would burn output tokens; the Worker turns that off (`chat_template_kwargs`, or
`/no_think` for Qwen3) and strips any leftover `<think>` blocks. Prompts are capped at 48,000 tokens per call.

Measured on a worst-case large repo (every prompt filling the budget): **about 990 Neurons per run, so about 10 runs per day
free**, versus roughly 2,800+ with the old default. Small repos cost a fraction of that. Every result shows its estimated Neurons.
Estimates are computed from token counts and Cloudflare's rates; the dashboard shows the real number.

### Never get stuck: automatic fallback

If Workers AI is out of quota or busy, the app continues on whatever else you configured, in this order, and tells you:

1. **Your own PC, free and unlimited** (`custom`): open the VeriForge page and click **Connect My PC** in the first-time popup (or Section 1). It auto-generates a pairing token and downloads a single installer (`veriforge-connect.cmd` on Windows, `veriforge-connect.sh` on macOS/Linux) that installs Node.js, Wrangler, Ollama, and `cloudflared` if missing, picks the best model for your hardware, starts the tunnel, and registers it with your Worker automatically—no terminal commands or URL copying needed.
   Or run the launcher directly from this repo:
   ```bash
   # One-time Worker setup: create the KV namespace (add its id to wrangler.toml)
   npx wrangler kv namespace create STATE

   # On your PC (auto-installs Node/Ollama/cloudflared if missing):
   .\veriforge-local.cmd --worker https://veriforge.<your-subdomain>.workers.dev --token <TUNNEL_TOKEN>
   # Or run the hardware-matched model locally without a Worker:
   .\veriforge-local.cmd --local-only   # or --chat for interactive terminal chat
   ```
   Press `Ctrl+C` when done to stop the tunnel and unregister it. (You can also still set `CUSTOM_LLM_BASE_URL` and `CUSTOM_LLM_MODEL` manually in `wrangler.toml`.)
2. **Groq** (`GROQ_API_KEY`): open Llama/Qwen models, free key, small tokens-per-minute limit so only compact prompts fit.
3. **Gemini** (`GEMINI_API_KEY`) and 4. **Hugging Face** (`HF_TOKEN`).

A fallback whose context window is too small for the prompt is skipped automatically. Picking a provider by hand in the page
never falls back to a different one.

## Configuration

| Name | Where | Purpose |
|---|---|---|
| `APP_PASSWORD` (+ optional `APP_USER`) | secret | Basic-auth login. **Set it**: the app spends your quota. |
| `STATE` | KV binding | Stores auto-generated pairing tokens and your PC's live tunnel URL |
| `TUNNEL_TOKEN` | secret | Optional manual bearer token (not needed when pairing from the UI) |
| `GITHUB_TOKEN` | secret | Higher GitHub rate limits (60 to 5,000/hr) and private repos for everyone |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, `HF_TOKEN` | secret | Optional hosted providers (can also be pasted in the page) |
| `AI_MODEL` | var | Pin one Workers AI model instead of the default chain |
| `CUSTOM_LLM_BASE_URL`, `CUSTOM_LLM_MODEL`, `CUSTOM_LLM_KEY` | var / secret | Manual OpenAI-compatible server override (https only) |
| `CONTEXT_TOKENS` | var | Override the per-call prompt budget (default: the model window, capped at 48,000) |
| `MAX_ZIP_MB` | var | Upload limit (default 25) |

## Develop and test

```bash
npm test                  # runs all unit and end-to-end tests on plain Node 20+
node test/stress.mjs      # 12,000-file / ~19 MB ZIP through the Worker, prints time and memory
cp .dev.vars.example .dev.vars && npm run dev   # local Worker (needs wrangler)
```

Layout: `src/index.js` (routes, auth, tunnel pairing/registration, streaming) · `src/setup-script.js` (self-contained PC installers) · `src/launcher.js` & `bin/local-llm.mjs` (PC-side launcher & execution sandbox bridge) · `src/pipeline.js` & `src/factory.js` (multi-agent LangGraph pipelines) · `src/eval.js` (leak-free model benchmarking) · `src/sandbox.js` (Fail-to-Pass + Pass-to-Pass execution verifier) · `src/graph.js` (`@langchain/langgraph/web` state graph adapter) · `src/repo.js` (ranking, targeted packing, anchors) · `src/zip.js` · `src/github.js` · `src/llm.js` (`@langchain/core` agent runnables, role budgets, prompt cache) · `src/validate.js` · `src/ui.js`.

Both single-task generation and the autonomous batch factory are orchestrated with `@langchain/langgraph/web` and `@langchain/core` agent runnables, running directly inside the Cloudflare Worker and in Node tests.
