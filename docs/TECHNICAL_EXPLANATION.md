# KODE_FACTORY Technical Explanation (Innodata AI Hackathon — Track 1)

## 1. Architecture Overview

**KODE_FACTORY** is an automated Coding Task Factory targeting the **Innodata AI Hackathon Track 1** specification with **`colinhacks/zod`** (TypeScript schema validation, MIT, `pnpm` + `vitest`) as its baseline starter repository.

The pipeline executes via **LangGraph (`@langchain/langgraph`)** (`discover_agent -> parallel_task_agents -> aggregate_agent`), where each task runs through:
1. **`ingest` & `locate`**: Tree filtering, symbol/content ranking, and budgeted context packing so repositories of any size (including large TypeScript monorepos) stay inside model context limits.
2. **`architect`**: Designs a realistic feature-development or behaviour-extension task specification (explicitly excluding bug-fix tasks) with unique title, category, problem statement, target modules, and observable Acceptance Criteria (`AC-1..AC-n`).
3. **`qa_author`**: Generates leak-free Fail-to-Pass automated tests (`vitest` / `node --test` / `pytest`) covering every acceptance criterion ID.
4. **`ref_swe` + `check` + `repair`**: Synthesizes minimal search/replace reference patches, applies static diagnostics, runs real sandbox F2P/P2P + mutation checks, repairs up to `maxIterations`, and assembles a **Harbor 0.25.x** task package (`src/harbor.js`).

## 2. Core Design Decisions & Assumptions

- **Zero Bug-Fix Policy**: `FEATURE_CATEGORIES` (`feature`, `api_extension`, `behavior_change`, `schema_rule`, `composition`) and `discoverTasks` enforce new capability development or behaviour modification rather than bug fixes.
- **Substantive 5-Task Variation**: Default suite generation produces **5 tasks** with Jaccard similarity filtering (`>= 0.6` rejection threshold in `deduplicateIdeas`) and domain-varied prompts so tasks differ in rules, validation behaviour, and interactions rather than simple renaming.
- **Harbor `0.25.x` Compliance (`src/harbor.js`)**:
  - `instruction.md`: Only visible file for candidate coding agents; zero patch/solution leakage.
  - `task.toml`: Records full 40-character `base_commit`, repository URL (`https://github.com/colinhacks/zod`), `test_runner = "vitest"`, MIT license, and resource limits.
  - `environment/Dockerfile`: Uses `node:22-bookworm-slim`, enables `corepack` + `pnpm`, clones `colinhacks/zod`, checks out `base_commit`, and runs `pnpm install --frozen-lockfile && pnpm build`.
  - `solution/solve.sh` + `solution/fix.patch`: Applies the unified diff cleanly inside `/app` and rebuilds.
  - `tests/test.sh` + `tests/fail_to_pass.json` + `tests/pass_to_pass.json`: Computes exact Harbor grading reward in `/logs/verifier/reward.txt` (`0.0` if any P2P regression fails; `1.0` if all F2P pass; fractional F2P pass ratio otherwise).
- **Resilient Execution & Fallback Chain**: Primary inference supports Cloudflare Workers AI, Google Gemini, Groq, Hugging Face, or a local PC Ollama/vLLM server over Cloudflare Tunnel, with automatic zero-quota fallback to `builtin-agent` (`src/builtin-agent.js`) when external providers hit rate/quota limits.

## 3. Running & Verifying Locally on `colinhacks/zod`

```bash
# 1. Clone baseline repository at a clean release tag / commit
git clone https://github.com/colinhacks/zod.git ../zod
cd ../zod
pnpm install && pnpm build && pnpm test -- --run

# 2. Generate 5 Harbor 0.25.x feature tasks + run validation & mutation checks
node ../veriforge-cloudflare/bin/kode-factory-zod.mjs --repo ../zod --out ./harbor-zod-tasks --count 5

# 3. Validate each generated task folder inside Harbor 0.25.x Docker containers
harbor run -p ./harbor-zod-tasks/task-1-* -a nop -k 1 -o ./harbor-runs/t1-nop --no-delete -y     # expected reward: 0.0
harbor run -p ./harbor-zod-tasks/task-1-* -a oracle -k 1 -o ./harbor-runs/t1-oracle --no-delete -y # expected reward: 1.0
```
