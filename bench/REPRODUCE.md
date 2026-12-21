# Reproducing Omega Benchmark Results

This guide documents how to reproduce every evaluation family reported in [`README.md`](../README.md) and pinned in [`release/benchmark-claims.json`](../release/benchmark-claims.json).

> **Evidence boundary & comparability disclosure**
> - **Keyless CI & OSS local harnesses** run directly from this repository with zero hidden state (`node packages/bench/dist/memory-eval-cli.js`, `pnpm bench`, `pnpm test:bench`, `pnpm bench:smoke`, and `omega bench official-run` with Harbor `0.24.0`).
> - **Sealed internal December 2026 evaluations** reported in [`README.md`](../README.md#frontier-benchmarks) and [`release/benchmark-claims.json`](../release/benchmark-claims.json) are Future AGI internal evaluations and are **not independently audited third-party leaderboard rankings**. Raw per-task JSONL receipts are not committed to this repository (to avoid leaking held-out test material or private grader fixtures) and are available on request.
> - **Grader provenance is explicit:** Per [`bench/README.md`](README.md), `OFFICIAL` identifies an upstream scorer, while `PORT`, `OURS`, `UNKNOWN`, and `labelled-substitute` are local results — never official third-party leaderboard scores.
> - **API-key authentication only for Anthropic:** Anthropic models authenticate via `ANTHROPIC_API_KEY` only (never OAuth). All OpenRouter/provider spend figures reflect direct provider billing with `0%` gateway markup.

---

## Reproducibility Matrix

| Benchmark Family | Sealed Dec-2026 Headline (`release/benchmark-claims.json`) | Reproduction Path | Credentials & Runtime | Grader Class |
| --- | --- | --- | --- | --- |
| **Keyless Memory CI** (`holdout`, `formats`, `livesource`) | `0` model calls, `0` cross-tenant leaks (`88.89%` holdout, `100%` format connector) | `node packages/bench/dist/memory-eval-cli.js --benchmarks holdout,formats,livesource` | None (offline, ~1 s) | `labelled-substitute` |
| **Omega Memory (`reconstructive: true`)** (`LongMemEval-S`, `BEAM 10M`, `MAB @262K`, `LoCoMo10`) | `98.60%` (`493/500`) LongMemEval-S · `75.74%` (`200/200`) BEAM 10M · `96% / 62%` MAB · `98.64%` LoCoMo10 | Opt-in `reconstructive: true` (`packages/core/src/contexts.ts`) + public datasets + judge/answerer model; default-store baseline via `memory-eval-cli.js` | Public datasets + model API key | Dual LLM judge (`get_anscheck_prompt` / Luna) · local retrieval port |
| **Terminal-Bench (`2.0`, `2.1`, `4.1`)** | `65.15%` (`43/66`) TB 4.1 (dual-family) · `87.64%` (`78/89`) TB 2.1 · `73.03%` (`65/89`) TB 2.0 DS H2H | Official Harbor `0.24.0` + `examples/terminal-bench/omega_tb_agent.py` (or `omega bench official-run` / `terminal-bench-release-clean-env.sh`) | Docker Engine, `uvx`, Harbor `0.24.0`, model API key | `OFFICIAL` (Harbor task verifier) |
| **Coding & Repo Q&A** (`SWE-bench Pro V2`, `SWE-Atlas-QnA-AA`, `LiveCodeBench v6`, `Codeforces GM-100`, `Aider Polyglot-225`) | `94.71%` (`197/208`) SWE-bench Pro V2 · `60.48%` (`75/124`) SWE-Atlas · `95.43%` (`167/175`) LCB v6 · `92.00%` (`92/100`) GM-100 · `99.56%` (`224/225`) Polyglot | `pnpm bench` (`livecodebench`, `swe-bench-verified`, `evalplus-*`, `bigcodebench`) + isolated Docker task runners (`--network=none`) | Docker Engine, pinned datasets (`HF_TOKEN` where gated), model API key | `OFFICIAL` (container test suites / 5-vote judge on SWE-Atlas) |
| **Policy, Tool-Use, MCP & Agentic** (`tau2-bench`, `tau3 Banking`, `BFCL v4`, `MCP-Bench`, `Meta GAIA2`, `AutomationBench`, `Design2Code-HARD`) | `91.37%` (`2,224` eps) tau2 · `74.23%` (`776` eps) tau3 · `85.69%` (`5,106`) BFCL v4 · `0.7699` MCP-Bench · `71.25%` (`570/800`) GAIA2 · `63.00%` AutomationBench | `pnpm bench` (`bfcl`, `tau2-bench`, `toolathlon`, `gaia-validation`, `webvoyager`, `spider2`) + `omega bench tau-plan/import/gate` + upstream suites | Suite datasets/Docker + model API key (+ UserSim for tau2/tau3) | `OFFICIAL` (upstream suites & BFCL AST) / `OURS` (`tau2-telecom`, `webvoyager`) |
| **6-Harness Same-Model Comparison** (`deepseek/deepseek-v4.1-flash-*`) | Dec-14 baseline: `73.03%` (`65/89`, `90.30%` KV, `$24.83` list / `$6.63` billed, `+12.36 pp` vs DeepAgents `p = 0.0127`) | Identical Harbor `0.24.0` containers, single locked OpenRouter model, `--max-retries 0`, paired McNemar + Wilson 95% CI + SHA-256 receipts | Docker Engine, `uvx`, Harbor `0.24.0`, `OPENROUTER_API_KEY`, competitor CLIs | `OFFICIAL` (Harbor container verifier) |

---

## Prerequisites & Workspace Setup

All commands below run from the root of a clean `future-agi/omega` checkout on Linux x64 or macOS:

- **Node.js** `>=22.18.0` and **pnpm** `10.12.1`
- **Python** `3.10+` and **`uv` / `uvx`** (required for official Harbor `0.24.0` runs)
- **Docker Engine** with >= 50 GiB free disk space (required for containerised Terminal-Bench, SWE-bench, LiveCodeBench, and isolated grading)

```bash
git clone https://github.com/future-agi/omega.git
cd omega
pnpm install --frozen-lockfile
pnpm build
```

If you only want the keyless memory verification lane without building all workspace packages, build `@omega/bench` and its dependencies directly:

```bash
pnpm --filter @omega/bench... build
```

Verify your checkout pin and claims manifest before launching any benchmark:

```bash
git rev-parse HEAD
pnpm check:benchmark-claims
```

---

## 1. Keyless CI & Memory Verification

Public CI runs these checks on every pull request with **zero API keys, zero external datasets, and zero network access**:

```bash
# 1) Build @omega/bench (if not already built via `pnpm build`)
pnpm --filter @omega/bench... build

# 2) Run the keyless memory governance, format-ingestion, and live-source lanes
node packages/bench/dist/memory-eval-cli.js \
  --benchmarks holdout,formats,livesource \
  --out /tmp/omega-memory-ci
```

Expected outputs in `/tmp/omega-memory-ci/report.md` and `/tmp/omega-memory-ci/report.json`:
- `Live model calls: 0 (failures 0)`
- One standalone report per benchmark (`omega-mem-holdout`, `omega-mem-format`, `omega-mem-livesource`) with reconciled denominators (`available - scored == sum(exclusions)`) and `labelled-substitute` grader provenance.
- Zero cross-tenant isolation leaks (`iso-1 = 1`, `iso-2 = 1`) and `1.0000` `survives` / `0.0000` `chrome@10` on the format connector arm.

Additional offline verification commands shipped in this checkout:

```bash
# Verify the keyless memory lane contract test run by CI
node --test examples/docs/memory/benchmarks/keyless-subset.test.ts

# Verify the Python benchmark wrapper, selector, reporter, and source custody tests
pnpm test:bench

# Run the built-in zero-key smoke benchmark (uses the offline echo model)
pnpm bench:smoke

# Verify the isolated self-improvement grader firewall tests
pnpm check:rsi-firewall

# Verify README.md headline numbers match release/benchmark-claims.json
pnpm check:benchmark-claims
```

See [`docs/public-docs/memory/benchmarks.md`](../docs/public-docs/memory/benchmarks.md) for the full July–August 2026 default-store measurement history.

---

## 2. Omega Memory (`reconstructive: true`) Benchmarks

### Opt-in Configuration (`reconstructive: true`)

Default memory mode leaves `reconstructive: false` (`packages/core/src/contexts.ts`, `BarMemAssemblyOptions.enabled = false` in `packages/memory/src/barmem/types.ts`) so existing store behavior stays byte-identical.

All December 2026 headline Omega Memory evaluations (**LongMemEval-S**, **BEAM 10M**, **MAB @262K**, **LoCoMo10**) enable active reconstructive retrieval (`reconstructive: true`), which runs in-process with **zero external vector database** and **0 ingest LLM calls required**:
- Lossless append-only L0 dialogue turns + compact session digests with immutable backpointers (`packages/memory/src/barmem/reconstructive-loop.ts`)
- In-process posting index over admitted records (`packages/memory/src/barmem/posting-index.ts`)
- Deterministic bitemporal chronology (`valid_time` vs `transaction_time`, `packages/memory/src/barmem/bitemporal-ledger.ts`)
- Compiled participant/entity hubs and entailment verification (`packages/memory/src/barmem/entity-hub.ts`, `packages/memory/src/barmem/entailment-gate.ts`)

Enable opt-in reconstructive memory in TypeScript context assembly:

```ts
import {
  agent,
  assembleContextPack,
  FileMemoryStore,
  renderContextPack,
} from "@future-agi/omega-core";

const memory = new FileMemoryStore(".omega/memory.json");
const assistant = agent({
  name: "Assistant",
  instructions: "Answer strictly from grounded memory.",
  model: "openai:gpt-6.3-astra",
  memory: { enabled: true, scopes: ["user"] },
});

const pack = await assembleContextPack({
  memory,
  agent: assistant,
  input: { input: "Which project timeline changed last quarter?", userId: "user-1" },
  context,
  options: {
    observationalMemory: {
      enabled: true,
      factResolve: false,
      sessionDigestMode: "always",
      reconstructive: true,
    },
  },
});
const rendered = renderContextPack(pack);
```

Verify the opt-in reconstructive assembly path offline (zero API keys) via its unit suite:

```bash
pnpm --filter @omega/core exec vitest run src/barmem-assembly.test.ts
```

### Public OSS Memory Evaluation Runner (`memory-eval-cli.js`)

To run retrieval and live answering/judging on the public **LongMemEval-S** and **LoCoMo** datasets with the shipped OSS runner (default-store mode `reconstructive: false`):

1. Download the public datasets into `<dataset-root>`:
   - `<dataset-root>/longmemeval/data/longmemeval_s.json` (LongMemEval-S, 500 questions)
   - `<dataset-root>/locomo/data/locomo10.json` (LoCoMo10, 1,986 questions across Cat 1–5)
2. Run deterministic retrieval (zero model calls):

```bash
node packages/bench/dist/memory-eval-cli.js \
  --dataset-root /path/to/memory-datasets \
  --benchmarks holdout,locomo,longmemeval \
  --lme-split s \
  --cutoffs 1,5,10,50 \
  --out bench/runs/memory-retrieval
```

3. Run paired live answering with the no-memory control arm (`--answer-controls`), explicit output token budget (`--answerer-max-output-tokens`, required with `--answer`), multi-run judge (`--judge-runs 3`), and a hard spend cap (`--cost-ceiling-usd`):

```bash
export OPENAI_API_KEY="<your-key>"        # or ANTHROPIC_API_KEY / OPENROUTER_API_KEY

node packages/bench/dist/memory-eval-cli.js \
  --dataset-root /path/to/memory-datasets \
  --benchmarks longmemeval,locomo \
  --lme-split s \
  --answer \
  --answer-controls \
  --provider openai \
  --model gpt-6.3-astra \
  --answerer-max-output-tokens 1024 \
  --context-k 20 \
  --judge-runs 3 \
  --cost-ceiling-usd 25 \
  --out bench/runs/memory-answering
```

Inspect all supported arm flags (including `--strategy`, `--join`, `--store`, `--price-in`, `--price-out`, `--judge-validation-only`):

```bash
node packages/bench/dist/memory-eval-cli.js --help
```

### Sealed December 2026 Opt-in Reconstructive Protocols

The December 2026 headline figures in [`release/benchmark-claims.json`](../release/benchmark-claims.json) evaluated opt-in `reconstructive: true` across four full long-horizon benchmarks (sealed internal Future AGI runs, not independently audited; raw per-task receipts available on request):

| Suite | Dataset & Denominator | Sealed Protocol & Judge | Headline Sealed Internal Result |
| --- | --- | --- | --- |
| **LongMemEval-S** | `500/500` questions (`longmemeval_s.json`) | Verbatim upstream `get_anscheck_prompt`, dual independent judges (J1/J2), matched same-model OFF vs ON causal ablation | `claude-opus-5-5`: **98.60% J1 (`493/500`) / 98.80% J2 (`494/500`)** · Dec-14 `gpt-6.3-astra`: **OFF `14.80%` (`74/500`) → ON `93.60%` (`468/500`)** (`+78.80 pp`, `396W/2L`, McNemar `p = 2.46e-115`) |
| **BEAM 10M** | `200/200` tasks, `115.68M` input tokens | Opt-in `reconstructive: true`, `0` ingest LLM calls, GPT-5.6 Luna judge (Partial & Strict rubrics), verbatim quote grounding | `claude-opus-5-5` (`v5.5`): **75.74% Partial / 72.12% Strict** (`443.5×` compression, `99.82%` grounding, `+9.34 pp` over published Mastra OM `66.4%`) · `gpt-6.3-astra` (`v6.0`): **66.98% / 63.28%** (`580.4×` compression) |
| **MAB @262K** | `200/200` tasks at 262K context | Single-Hop + Multi-Hop retrieval and answering splits | **96% Single-Hop / 62% Multi-Hop** (`+41.00 pp` over C-BM25 on multi-hop) |
| **LoCoMo10** | `1,986` questions across Categories 1–5 | Full 10-conversation set including Category 5 adversarial abstention, dual judges (J1/J2) | **98.64% J1 / 96.17% J2** (Cat 5 abstention `94.62%`) |

> Note: Per [`docs/public-docs/memory/benchmarks.md`](../docs/public-docs/memory/benchmarks.md#opt-in-reconstructive-mode), the standalone December 2026 opt-in reconstructive campaign harnesses (BEAM 10M, MAB @262K, and dual-judge LongMemEval-S/LoCoMo10 runners) are not wired into `memory-eval-cli.js`; the core reconstructive engine itself (`packages/memory/src/barmem/*` and `reconstructive: true` in `packages/core/src/contexts.ts`) is 100% open source in this repository.

---

## 3. Official Harbor `0.24.0` Terminal-Bench (`2.0`, `2.1`, `4.1`)

All Terminal-Bench results use unmodified official **Harbor `0.24.0`** task containers and official container verifiers via Omega's Harbor adapter (`examples/terminal-bench/omega_tb_agent.py` → `examples/omega-tb-bridge.mjs`).

### Step 1: Verify Harbor `0.24.0` and Pre-Pull Task Images

Pre-pulling task images serially prevents containerd ingest races and Docker bridge address-pool exhaustion:

```bash
uvx --from harbor==0.24.0 harbor --version
bash examples/terminal-bench/prepull-images.sh
```

> **Container hygiene rule:** Never run `docker image prune -af` while Harbor is pulling or executing tasks. Only reclaim unused bridge networks (`docker network prune -f`) between trials. See `examples/terminal-bench/run-tb2.sh`.

### Step 2: Run Official Harbor `0.24.0` (Zero Retries; Pure Single-Model Lock for TB 2.0 / 2.1)

Every official comparison run enforces:
- **Pure single-model lock (TB 2.0 H2H & TB 2.1):** One model ID for every turn; zero fallback or helper models.
- **Dual-family multi-model disclosure (TB 4.1 `v60-k1`):** The sealed `65.15%` (`43/66`) Terminal-Bench 4.1 headline run used dual-family `gpt-6.2-astra` + `claude-opus-5-5` with fallbacks (`claude-fable-5-2`, `grok-4.7`). Any single-model TB 4.1 command below is an example configuration that may score differently.
- **Zero retries:** `--max-retries 0` and `OMEGA_TB_VERIFICATION_RETRY_COUNT=0` (single-pass `k=1` strict ITT — every task counts in the denominator).
- **Standard timeout:** `--agent-timeout-multiplier 1.0`.
- **Forbidden-path isolation:** `OMEGA_TB_FORBIDDEN_PATHS=solution.sh` and `OMEGA_TB_READONLY_PATHS=run-tests.sh,tests` (enforced by `examples/omega-tb-bridge.mjs`).

```bash
export PYTHONPATH="$PWD/examples/terminal-bench"

# Example A: OpenRouter single-model lock (DeepSeek V4.1 Flash H2H protocol)
export OPENROUTER_API_KEY="<your-key>"
export OMEGA_TB_API_KEY_ENV=OPENROUTER_API_KEY
export OMEGA_TB_BASE_URL="https://openrouter.ai/api/v1"
export OMEGA_TB_MODEL="deepseek/deepseek-v4.1-flash-1017"
export OMEGA_TB_MAX_TURNS=40
export OMEGA_TB_VERIFICATION_RETRY_COUNT=0

uvx --from harbor==0.24.0 harbor run \
  -d terminal-bench@2.0 \
  --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent \
  -m "$OMEGA_TB_MODEL" \
  -k 1 \
  -n 4 \
  --max-retries 0 \
  --agent-timeout-multiplier 1.0
```

For **Terminal-Bench 2.1** (`89` tasks), switch `-d` and the locked single model:

```bash
# Terminal-Bench 2.1 (89 tasks, e.g. pure single-model gpt-6.2-astra)
export OPENAI_API_KEY="<your-key>"
export OMEGA_TB_API_KEY_ENV=OPENAI_API_KEY
export OMEGA_TB_BASE_URL="https://api.openai.com/v1"
export OMEGA_TB_RESPONSES_API=1
export OMEGA_TB_MODEL="gpt-6.2-astra"

uvx --from harbor==0.24.0 harbor run \
  -d terminal-bench@2.1 \
  --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent \
  -m "$OMEGA_TB_MODEL" \
  -k 1 -n 4 --max-retries 0 --agent-timeout-multiplier 1.0
```

For **Terminal-Bench 4.1** (`66` official Harbor tasks: `63` CPU + `3` GPU), the sealed `65.15%` (`43/66`) `v60-k1` headline run used **dual-family `gpt-6.2-astra` + `claude-opus-5-5` with fallbacks (`claude-fable-5-2`, `grok-4.7`)** (not a single-model run). The command below is an example single-model configuration that may score differently:

```bash
# Terminal-Bench 4.1 (66 tasks: 63 CPU + 3 GPU)
# Sealed 65.15% (43/66) headline used dual-family gpt-6.2-astra + claude-opus-5-5 with fallbacks (claude-fable-5-2, grok-4.7).
# Example single-model config below (may score differently):
export ANTHROPIC_API_KEY="<your-key>"
export OMEGA_TB_PROVIDER=anthropic
export OMEGA_TB_API_KEY_ENV=ANTHROPIC_API_KEY
export OMEGA_TB_MODEL="claude-opus-5-5"

uvx --from harbor==0.24.0 harbor run \
  -d terminal-bench@4.1 \
  --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent \
  -m "$OMEGA_TB_MODEL" \
  -k 1 -n 4 --max-retries 0 --agent-timeout-multiplier 1.0
```

You can also use the bundled convenience wrapper (which adds the `docker network prune -f` guard and disk-space watchdog):

```bash
TB_BACKEND=openrouter TB_MODEL=deepseek/deepseek-v4.1-flash-1017 \
  bash examples/terminal-bench/run-tb2.sh -k 1 -n 4
```

### Step 3: Headless `omega chat` & CLTH Harness Flags

When running Omega directly inside a container or headless harness loop (including the CLTH autonomous compute controller in `packages/core/src/pid-budget-controller.ts` and sticky `prompt_cache_key` in `packages/core/src/openai-responses-adapter.ts`):

```bash
# Headless single-model invocation (zero retries, structured JSON turn stream)
OMEGA_MAX_OUTPUT_TOKENS=off \
  omega chat \
  --backend openrouter \
  --model deepseek/deepseek-v4.1-flash-1017 \
  --no-tui \
  --plain \
  --dangerously-allow-all-tools \
  --max-retries 0 \
  --solo \
  --json
```

Key CLTH / autonomous harness environment knobs (verified in `packages/core/src/pid-budget-controller.ts`):
- `OMEGA_MAX_OUTPUT_TOKENS=<n|off>`: per-turn output token cap (`off` disables clamping for long-horizon reasoning models).
- `OMEGA_AUTONOMOUS_CONVERGENCE_MS` / `OMEGA_AUTONOMOUS_WRAPUP_MS`: autonomous pacing horizons in milliseconds.
- `OMEGA_AUTONOMOUS_CONVERGENCE_TURNS` / `OMEGA_AUTONOMOUS_WRAPUP_TURNS`: autonomous turn-budget pacing thresholds.
- `--verify-gate on|off`: controls the end-of-turn test-verification reminder in one-shot runs (default `on`).
- Sticky KV-cache prefixing: `StructuredResponsesProvider` derives a deterministic per-session `prompt_cache_key` (`omega-sess-<id>`) and preserves monotonic prefix immutability across turns (`packages/core/src/openai-responses-adapter.ts`).

### Step 4: Official Campaign Receipts & Release-Gate Wrapper

To produce a signed official manifest, import Harbor job results, and run policy gates:

```bash
omega bench official-plan \
  --runner harbor --runner-launcher uvx \
  --agent omega-terminal-agent \
  --model deepseek/deepseek-v4.1-flash-1017 \
  --dataset terminal-bench@2.0 \
  --n-attempts 1 \
  --out .omega/experiments/terminal-bench-2/manifest.json

omega bench official-run \
  --manifest .omega/experiments/terminal-bench-2/manifest.json

omega bench official-import jobs/<harbor-job-name> \
  --manifest .omega/experiments/terminal-bench-2/manifest.json \
  --out .omega/experiments/terminal-bench-2/evidence.json

omega bench official-gate \
  .omega/experiments/terminal-bench-2/evidence.json \
  --preset release-candidate --json
```

For Terminal-Bench release promotion campaigns (which require a cleared environment and immutable pinned image digests), invoke the clean-environment wrapper directly — never via `npm`/`pnpm` scripts:

```bash
sh bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-clean-env.sh \
  --source-receipt /trusted/receipts/terminal-bench-source.json \
  --run-dir /trusted/runs/terminal-bench-release-001 \
  --authority-dir /trusted/private/terminal-bench-authority
```

See [`bench/harnesses/tui-real-simulation/pty-harness/TERMINAL-BENCH-RELEASE.md`](harnesses/tui-real-simulation/pty-harness/TERMINAL-BENCH-RELEASE.md) and [`experiments/terminal-bench-2/README.md`](../experiments/terminal-bench-2/README.md).

---

## 4. Coding & Repository Q&A Benchmarks

### Local OSS `pnpm bench` Coding Suites (`LiveCodeBench`, `SWE-bench Verified`, `EvalPlus`, `BigCodeBench`)

The repository ships `OFFICIAL` isolated Docker graders for `livecodebench` (vendoring byte-identical upstream `lcb_runner/evaluation/testing_util.py` at `bench/harnesses/tui-real-simulation/pty-harness/coding-bench-lcb-testing-util.py`), `swe-bench-verified`, `evalplus-humanevalplus`, `evalplus-mbppplus`, and `bigcodebench`:

```bash
# 1) Fetch and verify pinned source material into ignored bench/data/
pnpm bench fetch livecodebench
pnpm bench verify livecodebench

# 2) Build the normalized coding corpus (first run populates bench/data/staged; later runs add --offline)
TUI_SIM_CORPUS_CACHE="$PWD/bench/data/staged" \
  node bench/harnesses/tui-real-simulation/pty-harness/coding-bench-corpus.mjs \
  --only=livecodebench \
  --out bench/data/livecodebench-corpus.json

# 3) Check backend readiness and dry-run selection before spending tokens
node bench/harnesses/tui-real-simulation/pty-harness/preflight-backend.mjs anthropic
pnpm bench check livecodebench --corpus bench/data/livecodebench-corpus.json --all-tasks
pnpm bench run livecodebench \
  --corpus bench/data/livecodebench-corpus.json \
  --all-tasks \
  --backend anthropic \
  --model claude-opus-5-5 \
  --dry-run

# 4) Execute live run and print the structured family report
pnpm bench run livecodebench \
  --corpus bench/data/livecodebench-corpus.json \
  --all-tasks \
  --backend anthropic \
  --model claude-opus-5-5

pnpm bench report bench/runs/<run-directory>
```

For `swe-bench-verified` (`500` human-validated instances, pinned `official-testspec-docker`), follow the identical flow with `pnpm bench fetch swe-bench-verified` and [`INTEGRATION-swe-bench-verified.md`](harnesses/tui-real-simulation/pty-harness/INTEGRATION-swe-bench-verified.md). For `evalplus-humanevalplus`, `evalplus-mbppplus`, and `bigcodebench`, see [`INTEGRATION-coding-bench.md`](harnesses/tui-real-simulation/pty-harness/INTEGRATION-coding-bench.md).

### Sealed December 2026 Extended Coding & Repo Q&A Protocols

| Benchmark | Cohort & Isolation | Grader / Protocol | Sealed Internal Result |
| --- | --- | --- | --- |
| **SWE-bench Pro V2** | Partial cohort: `208` of `642` preregistered V2 tasks graded (`21` infra-disconnect excluded; `0/208` NOP; `HARD-51` `48/51`, `Stratified-36` `35/36`) | Paired same-model ON vs OFF ablation in isolated per-instance Docker TestSpec containers | `gpt-6.3-astra`: **94.71% (`197/208`) ON** vs `91.35%` (`190/208`) OFF (`+3.37 pp`, `12W/5L`, `p = 0.1435` NS); initial `115` cohort `96.52%` (`111/115`); prior `claude-opus-5-5` Stratified-36 `94.44%` (`34/36`) |
| **SWE-bench Multilingual** | `300/300` tasks across 9 languages, 41 repos | Official per-repo Docker test harness + matched paired-60 control vs `mini-SWE-agent 2.4.6` | `gpt-6.2-astra`: **79.33% (`238/300`)**, Wilson 95% LB `74.39%` (paired-60 control `86.67%` vs `83.33%`, `2W/0L`, `p = 0.50`, non-significant) |
| **SWE-Atlas-QnA-AA** | `124/124` repository Q&A tasks in `--network=none` Docker containers | Paired ON vs OFF ablation; official rubric criteria + Dec-14 exact 5-vote `gpt-6-luna` judge (`6,058/6,058` 100% pure calls) | `gpt-6.2-astra` (`Omega v4.1`): **60.48% (`75/124`) ON** vs `45.97%` (`57/124`) OFF (`+14.51 pp`, `p = 0.000534`, `92.34%` crit.) · Dec-14 `gpt-6.3-astra` `xhigh` (`Omega v5.2`): **43.55% (`54/124`) ON** vs `37.10%` (`46/124`) OFF (`+6.45 pp`, `14W/6L`, `p = 0.1153`, `-15.0%` input tokens) |
| **LiveCodeBench v6** | `175/175` contamination-controlled post-cutoff tasks | Official deterministic hidden-test execution (`coding-bench-lcb-testing-util.py`) | `claude-opus-5-5`: **95.43% (`167/175`)** (`167/167 = 100.00%` exact-gradable) |
| **Codeforces GM-100** | `100/100` Grandmaster-tier problems, `2,979` hidden tests | Isolated container compilation & execution against full hidden test bank | `claude-opus-5-5`: **92.00% (`92/100`)** (`v6.0`: `91/100`) |
| **Aider Polyglot-225** | `225/225` exercises across 6 languages | Official `--tries 2`, blind single-pass, and zero-hidden-test self-improvement with isolated data-only grader firewall (`pnpm check:rsi-firewall`, `8/8` tamper attempts blocked) | `claude-opus-5-5`: **99.56% (`224/225`)** official `--tries 2` · **217/225** blind · **94.67% (`213/225`)** zero-hidden-test self-improvement (`+1` task over matched bare seed `212/225`) |

---

## 5. Policy, Tool-Use, MCP & Agentic Suites

### The 20-Suite `pnpm bench` Catalog

List every suite, its harness family, adapter status (`supported` vs `blocked`), and grader class (`OFFICIAL`, `PORT`, `OURS`, `UNKNOWN`):

```bash
pnpm bench list
pnpm bench plan all
```

Fetch, verify, check, dry-run, and execute any supported suite (e.g., `bfcl`, `tau2-bench`, `toolathlon`, `spider2`, `gaia-validation`, `webvoyager`):

```bash
pnpm bench fetch bfcl
pnpm bench verify bfcl
pnpm bench check bfcl --corpus bench/data/bfcl-corpus.json --count 20
pnpm bench run bfcl \
  --corpus bench/data/bfcl-corpus.json \
  --count 20 \
  --backend anthropic \
  --model claude-opus-5-5 \
  --dry-run
```

> **Protocol scope warning (do not conflate local ports with official full-suite runs):**
> - `pnpm bench bfcl` covers the pinned single-turn AST categories (`OFFICIAL` scorer; see [`INTEGRATION-bfcl.md`](harnesses/tui-real-simulation/pty-harness/INTEGRATION-bfcl.md)).
> - `pnpm bench tau2-bench` covers only the pinned `tau2-telecom` split with deterministic local assertions (`OURS`).
> - `pnpm bench webvoyager` (`OURS`), `pnpm bench browsecomp` (`OURS`), `pnpm bench spider2` (`PORT`), and `pnpm bench gaia-validation` (`UNKNOWN`) are local/subset runners; never report them as full official third-party leaderboard runs.

### Official `tau2-bench` Plan / Import / Gate CLI

Omega ships first-class `tau2-bench` manifest, import, and gating commands in the CLI (`packages/cli`):

```bash
omega bench tau-plan \
  --agent-llm anthropic:claude-opus-5-5 \
  --user-llm openai:gpt-5.6-sol \
  --out bench/runs/tau2-manifest.json

omega bench tau-import path/to/tau2-results.json \
  --manifest bench/runs/tau2-manifest.json \
  --dataset-version 1.0.1 \
  --out bench/runs/tau2-evidence.json

omega bench tau-gate bench/runs/tau2-evidence.json \
  --min-pass-at-k 4:0.5 \
  --require-core-domains \
  --require-dataset-pinned \
  --json
```

### Sealed December 2026 Policy, Tool-Use, MCP, Agentic & Systems Protocols

- **tau2-bench v1.0.1** (`2,224` episodes across Airline, Retail, Telecom; pure `claude-opus-5-5`): **91.37% macro `pass^1`** (`p = 0.0270` vs OFF; micro `90.79% pass^1 / 83.68% pass^4`; Airline `87.50%`, Retail `86.18%`, Telecom `98.68%`). *Comparability disclosure:* ran under `GPT-5.6 Sol low` UserSim (external `taubench.com` uses `GPT-5.2` UserSim).
- **tau3 Banking Knowledge** (`776` episodes, query-blind under `GPT-5.6 Sol low` UserSim): **74.23% `pass^1` / 55.67% `pass^4`** (`+23.71 pp` vs OFF, `p = 6.53e-16`, `-56.9%` KB calls).
- **BFCL v4** (`5,106` same-model causal ablation pairs, pure `claude-opus-5-5`): **85.69% overall** (`78.22% → 85.69%`, `+7.47 pp`), **81.87% multi-turn** (`69.38% → 81.87%`, `+12.50 pp`); `800/800` 4-split multi-turn cohort **81.50%** (`652/800`, `+13.12 pp`, `p = 9.10e-21`, `-78.5%` irrelevance errors).
- **MCP-Bench** (`96/96` paired & live multi-server MCP tasks): `claude-opus-5-5` Virtual MCP **0.7699** (`-82.04%` prompt tokens); `gpt-6.3-astra` (`v11`) `96/96` paired ablation OFF `0.6681` → ON **0.7111** (`+0.0430`, `69W/3T/24L`, `p = 2.59e-8`, `-73.82%` prompt tokens, `-65.71%` tool calls).
- **Meta GAIA2** (`800/800` Core 5 `v3.2` + matched `160`-task `mini` ablation, pure `claude-opus-5-5`): **71.25%** (`570/800` Core 5) and `mini` **68.12%** (`109/160`) vs `35.62%` (`57/160`) OFF (`+32.50 pp`, `58W/6L`, `p = 9.03e-12`; no leaderboard rank claim).
- **AutomationBench Public-600** (`600/600`): **63.00%** (`378/600` on Claude Fable 5.2; Workflow-OS `v9.1-Fast` on `claude-opus-5-5`: `60.50%` at `2.87×` speedup, `92.9 s` vs `267.5 s`).
- **Design2Code-HARD**: pure `claude-opus-5-5` **0.9619** visual/layout fidelity.
- **TrajectDB** (`24`-query, `10.34M` spans, Hot SSD, `0`-cache exact parity): `TrajectDB v1.4.0` parity cohort vs unreleased ClickHouse master `26.12.1.1499` — **1.94× per-query median** (`1.44×` P50 `22.5 ms` vs `32.4 ms`, `2.16×` P95 excl. `A5`/`A6`; including 2 rare `0.002%` full-text needle queries `A5`/`A6` yields `138.6×` tail Cold P95 `86.5 ms` vs `11,991.2 ms`). *Scope disclosure:* TrajectDB is a closed private-beta companion engine; this repository ships the OSS client only.

---

## 6. Same-Model 6-Harness Comparison Protocol

To isolate **agent harness quality** from model capability, every harness is evaluated on the **exact same locked model**, identical unmodified **Harbor `0.24.0`** task containers, and stock headless invocation flags.

### Apples-to-Apples Protocol Invariants

1. **Single-model lock via OpenRouter:** Every harness targets the identical model ID (`deepseek/deepseek-v4.1-flash-1017` in the sealed Dec-14 cohort, or another single OpenRouter model ID pinned across all arms) through OpenRouter (`https://openrouter.ai/api/v1`) with `0%` gateway markup. Zero secondary models, zero judge-in-the-loop retries, and `100%` HTTP 200 single-model purity verified in `audit.json`.
2. **Identical Harbor `0.24.0` environment:** `terminal-bench@2.0` (`89/89` tasks), `--max-retries 0`, `--agent-timeout-multiplier 1.0`, `-k 1` strict ITT (timeouts, caps, and harness crashes count as `0` in the `89`-task denominator).
3. **Stock headless harness arms:**
   - **Omega CLI & Harness** (`omega_tb_agent:OmegaTerminalBenchAgent` / headless `omega chat --no-tui --dangerously-allow-all-tools --max-retries 0`)
   - **Claude Code** (stock headless CLI via OpenRouter-compatible Anthropic endpoint)
   - **LangChain DeepAgents** (stock CLI headless loop)
   - **Pi** (stock headless coding loop)
   - **OpenCode** (stock headless CLI)
   - **Stock Codex** (matched-model harness control arm)
4. **Metrics recorded per arm & per task:**
   - **Strict ITT solve rate** (`solved / 89`) + **Wilson 95% CI** (`[lo, hi]`)
   - **Paired exact two-sided McNemar test** (`W/L`, `p`-value) on identical task IDs against every peer harness
   - **KV cache hit rate** (`sum(cached_prompt_tokens) / sum(prompt_tokens)`)
   - **List-price USD** (computed from published model token rates) and **actual OpenRouter billed USD** (`$/run` and `$/solved`)
   - **Latency** (median and total wall-clock seconds) and **failure telemetry** (turn caps, time caps, recursion crashes)

### SHA-256 Receipt & Integrity Verification

Every sealed campaign writes an immutable receipt bundle (`manifest.json`, `audit.json`, `REPORT.md`, `results.jsonl`, and `SHA256SUMS.txt`) alongside the SHA-256 hash of `packages/cli/dist/index.js`. Verify any receipt bundle locally:

```bash
# Verify bundle checksums
(cd path/to/sealed-receipt-dir && sha256sum -c SHA256SUMS.txt)

# Verify strict ITT denominator, 100% single-model purity, and zero retries from audit.json
jq '{
  model: .model,
  harbor_version: .harbor_version,
  max_retries: .max_retries,
  total_tasks: .total_tasks,
  solved: .solved,
  itt_pass_rate: (.solved / .total_tasks),
  kv_cache_hit_pct: .kv_cache_hit_pct,
  list_usd: .list_usd,
  billed_usd: .billed_usd,
  non_target_model_calls: .non_target_model_calls
}' path/to/sealed-receipt-dir/audit.json
```

### Sealed Dec-14 Baseline (`deepseek/deepseek-v4.1-flash-1017`, `89/89` Harbor `0.24.0`)

Internal Future AGI evaluation, not independently audited; raw artifacts available on request:

| Harness | TB 2.0 Full (`89/89`) | TB 2.0 Hard-30 | TB 4.1 Hard Panel (`k16`) | KV Cache / List & Billed Spend | Paired McNemar vs Dec-14 Omega |
| --- | --- | --- | --- | --- | --- |
| **Omega CLI & Harness (`Dec-14`, `v7.0-Single`)** | **73.03%** (`65/89`, 95% CI `[63.00%, 81.16%]`) | **50.00%** (`15/30`) | **43.75%** (`7/16`, `0` caps) | `90.30%` KV · `$24.83` list (`$0.382/sol.`, `-47.3%` vs Dec-3) · `$6.63` billed (`$0.102/sol.`) | Reference arm (`6,680/6,680` HTTP 200 pure) |
| **Claude Code (`2.1.325`)** | `64.04%` (`57/89`) | `46.67%` (`14/30`) | `25.00%` (`4/16`, `6` turn + `3` time caps) | `$29.63` list (`$0.520/sol.`, `717 s`) | Omega `+8.99 pp` NS (`15W/7L`, `p = 0.134`), `1.75×` TB 4.1 `k16` |
| **LangChain DeepAgents (`0.2.16`)** | `60.67%` (`54/89`) | `40.00%` (`12/30`) | `18.75%` (`3/16`, `8/16` crashes) | `$22.11` list (`$0.410/sol.`, `607 s`) | Omega **`+12.36 pp` sig. win** (`14W/3L`, `p = 0.0127`), `2.33×` TB 4.1 `k16` |
| **Pi (`1.7.0`)** | `74.16%` (`66/89`) | `46.67%` (`14/30`) | `25.00%` (`4/16`, `0` caps) | `$15.26` list (`$0.231/sol.`, `316 s`) | Statistical tie (`9W/10L`, `p = 1.0`) |
| **OpenCode (`1.19.6`)** | `75.28%` (`67/89`) | `56.67%` (`17/30`) | `18.75%` (`3/16`, `2` time limits) | `$13.85` list (`$0.207/sol.`, `421 s`) | Statistical tie (`11W/13L`, `p = 0.839`) |

*Matched-model speed control vs Stock Codex (`k16`, same model & containers):* With sticky KV-cache prefixing (`94.30%` KV cache hit rate), Omega ran **`2.19×` faster than Stock Codex** (`973.5 s` vs `2,133.0 s`).

---

## References

- Source-of-truth claims ledger: [`release/benchmark-claims.json`](../release/benchmark-claims.json)
- Local 20-suite harness manual: [`bench/README.md`](README.md) · [`bench/suites.json`](suites.json) · [`bench/sources/README.md`](sources/README.md)
- Memory evaluation protocol & default-store history: [`docs/public-docs/memory/benchmarks.md`](../docs/public-docs/memory/benchmarks.md) · [`docs/public-docs/memory/evaluation.md`](../docs/public-docs/memory/evaluation.md)
- Benchmarking measurement rules: [`docs/public-docs/production/benchmarking.md`](../docs/public-docs/production/benchmarking.md)
- Terminal-Bench official adapter & release gate: [`examples/terminal-bench/README.md`](../examples/terminal-bench/README.md) · [`experiments/terminal-bench-2/README.md`](../experiments/terminal-bench-2/README.md) · [`TERMINAL-BENCH-RELEASE.md`](harnesses/tui-real-simulation/pty-harness/TERMINAL-BENCH-RELEASE.md)
