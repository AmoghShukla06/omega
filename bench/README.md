# Benchmarks

See [`bench/REPRODUCE.md`](REPRODUCE.md) for the step-by-step reproduction guide covering every benchmark family in the root README.

Use `pnpm bench` (or `python3 bench/bench.py`) from the repository root. The default lists the twenty source catalog entries and their current harness limitations. Listing, planning, checking and dry runs do not launch a model or runtime readiness checks.

Prerequisites: Python 3.10+, Node.js 22, and the repository's pnpm dependencies and built Omega CLI for execution. Individual suites have additional runtime, dataset, and provider requirements; the existing selector and run-cycle guards still apply.

```sh
pnpm bench list
pnpm bench plan all
pnpm bench fetch evalplus-humanevalplus
pnpm bench verify evalplus-humanevalplus
```

`fetch` downloads pinned source material into ignored `bench/data/`. It does not install benchmark runtimes, accept gated dataset terms, normalize a corpus, or run a benchmark. `verify` checks the acquisition receipt and pinned material. `fetch all` visits every catalog entry and returns nonzero if any source is unavailable, including the manual AppWorld installation. [Source acquisition details](sources/README.md).

## Select and run

Supply a normalized corpus from the existing harness builders. Keep it in `bench/data/` or outside Git. Raw downloaded parquet/repositories are not normalized corpora.

```sh
pnpm bench check evalplus-humanevalplus --corpus bench/data/corpus.json --count 5
pnpm bench run evalplus-humanevalplus --corpus bench/data/corpus.json --count 5 --backend BACKEND --model MODEL --dry-run
pnpm bench run evalplus-humanevalplus --corpus bench/data/corpus.json --count 5 --backend BACKEND --model MODEL
```

Replace `BACKEND` and `MODEL` with the provider and model you intend to use. An explicit `run` starts that provider through the real harness; `--dry-run` only prepares the exact command and private selection receipt. `--count` is per suite. Use `--all-tasks` instead to select every row admitted by the existing runnable selector from your supplied corpus. That does not imply the corpus contains the full upstream dataset.

To cover the whole catalog:

```sh
pnpm bench check all --corpus bench/data/corpus.json --all-tasks
pnpm bench run all --corpus bench/data/corpus.json --count 5 --backend BACKEND --model MODEL --dry-run
pnpm bench run all --corpus bench/data/corpus.json --count 5 --backend BACKEND --model MODEL --allow-partial
```

Without `--allow-partial`, `run all` performs selection and refuses to launch if any suite is unavailable. With it, supported selections execute, while every missing/blocked suite remains visible and the overall command returns nonzero/incomplete. It never silently calls a subset a complete twenty-suite run. The two EvalPlus entries select their own `codingBench.variant`.

Execution delegates to `select-batch.mjs --spec --runnable`, `run-cycle.mjs --spec`, and `campaign-report.mjs`. Existing source checks, per-task limits, preflight, grading, annotation quarantine and runtime cleanup remain in those harnesses. The wrapper does not create a new grader or bypass readiness. Historical runs are not reused or retried automatically.

## Read the result

Each check/run creates a new private directory under ignored `bench/runs/` (override with `--output`). Its receipt binds the original corpus, exact family-filtered corpus and selected spec hashes, selected IDs, command, outcome, task results and report. Filtered corpora and specs can contain hidden scoring material: files are mode0600, directories0700, and task contents are not printed by the wrapper. Keep raw run artifacts private.

Execution creates fresh workspaces and generated state under that suite's private run directory. It pins `packages/cli/dist/index.js` from this checkout and records its hash; build with `pnpm install` and `pnpm build` first. Inherited `OMEGA_BIN`, fixture-plan and result-basename overrides are discarded and their names recorded. Provider credentials and benchmark data configuration remain available to the existing harness. Terminal-Bench release-gate mode is refused here; use its dedicated release command below.

```sh
pnpm bench report bench/runs/RUN_DIRECTORY
```

`selected` and `dry-run` mean **zero tasks executed**. `graded` requires the real task receipt to say the task executed and its evaluator ran with a verdict; it does not mean the answer passed. Exit0 from a child with missing/unevaluated results is incomplete. Scores and denominators come from the existing reporter, per family. The wrapper publishes no blended score. Exit0 means the requested check/dry-run/run phase completed; exit2 means blocked, invalid, failed or incomplete.

Grader class is part of the protocol: `OFFICIAL` identifies an upstream scorer, not proof that every upstream task or evaluation condition was covered. `PORT` and `OURS` are local results, never official benchmark scores. `UNKNOWN` remains unknown; the wrapper does not silently upgrade it. In particular GAIA uses a scorer port and AssistantBench has an official scorer adapter, but the current campaign reporter has no provenance entry for either.

## Current suite mapping

| Catalog suite | Harness family | Grader class | Adapter |
| --- | --- | --- | --- |
| appworld | appworld | UNKNOWN | blocked |
| assistantbench | assistantbench | UNKNOWN | supported |
| bfcl | bfcl | OFFICIAL | supported |
| bigcodebench | bigcodebench | OFFICIAL | supported |
| browsecomp | browsecomp | OURS | supported |
| evalplus-humanevalplus | evalplus | OFFICIAL | supported |
| evalplus-mbppplus | evalplus | OFFICIAL | supported |
| gaia-validation | gaia | UNKNOWN | supported |
| jobbench | jobbench | UNKNOWN | blocked |
| livecodebench | livecodebench | OFFICIAL | supported |
| mcp-atlas | mcp-atlas | UNKNOWN | blocked |
| mle-bench | mle-bench | UNKNOWN | blocked |
| osworld-verified | osworld-verified | UNKNOWN | blocked |
| spider2 | spider2 | PORT | supported |
| swe-bench-verified | swe-bench-verified | OFFICIAL | supported |
| tau2-bench | tau2-telecom | OURS | supported |
| terminal-bench-2-1 | terminal-bench | OFFICIAL | supported |
| toolathlon | toolathlon | OFFICIAL | supported |
| webvoyager | webvoyager | OURS | supported |
| zclawbench | zclawbench | UNKNOWN | blocked |

`plan SUITE` displays its concrete builder/export and limitation. Six adapters are currently blocked: AppWorld, JobBench, MCP-Atlas, MLE-Bench, OSWorld and ZClawBench. Others may still be unavailable because data, Python environments, Docker, gated access or task material is missing. Local-only Spider2/Toolathlon subsets and local BrowseComp/WebVoyager/tau2 grading are explicitly identified in the catalog. Do not report them as full official-protocol runs.

## Build a corpus using existing code

The existing harness is `bench/harnesses/tui-real-simulation/pty-harness/`. Its per-family modules and `INTEGRATION-*.md` documents own staging and scoring rules.

`pnpm bench fetch <suite>` downloads and verifies raw source artifacts under `bench/data/<suite>/`. The coding corpus normalizer uses its own staged cache under `TUI_SIM_CORPUS_CACHE` (`bench/data/staged`). On a fresh checkout, populate that staged cache once **without** `--offline`, then pass `--offline` on subsequent offline builds:

```sh
# First time (populates bench/data/staged and writes bench/data/corpus.json):
TUI_SIM_CORPUS_CACHE="$PWD/bench/data/staged" node bench/harnesses/tui-real-simulation/pty-harness/coding-bench-corpus.mjs --only=evalplus-humanevalplus --out bench/data/corpus.json

# Subsequent offline rebuilds (reuses bench/data/staged):
TUI_SIM_CORPUS_CACHE="$PWD/bench/data/staged" node bench/harnesses/tui-real-simulation/pty-harness/coding-bench-corpus.mjs --only=evalplus-humanevalplus --offline --out bench/data/corpus.json
```

### Readiness preflight before live runs

Run `--dry-run` first to verify suite selection and corpus hashes without launching a model or readiness checks:

```sh
pnpm bench run evalplus-humanevalplus --corpus bench/data/corpus.json --count 5 --backend BACKEND --model MODEL --dry-run
```

A live `pnpm bench run ... --backend <vendor> --model <id>` delegates to `run-cycle.mjs`, which fail-closes with `status: "aborted-readiness"` (or `"aborted-preflight"`) in `bench/runs/<run-id>/<suite>/runs/cycle.json` if the selected batch environment prerequisites or a fresh backend readiness receipt are missing, and `bench/runs/<run-id>/<suite>/execution-receipt.json` surfaces that reason alongside `bench/runs/<run-id>/receipt.json`. Verify backend readiness with `node bench/harnesses/tui-real-simulation/pty-harness/preflight-backend.mjs <vendor>` before live execution.

For a prepared full local environment, `build-corpus-10k.mjs --offline --out-dir bench/data/corpus` reuses canonical source locks. That aggregate builder has a family cap, blocked exclusions and source prerequisites outside this catalog; its historic name is not a promise of full-suite coverage. Missing-material `blocks` and empty output from a builder are not passes. Preserve source integrity; do not auto-quarantine mismatches or lower limits to make a build pass.

Terminal-Bench acquisition currently uses a newer upstream pin than some historical harness task hashes. Its existing `terminal-bench-source-integrity.mjs` must accept the selected material. Ordinary wrapper runs are non-promotional. Terminal-Bench release/promotion campaigns must invoke `terminal-bench-release-clean-env.sh` directly; `omega bench official-run` is a separate Terminal-Bench/Harbor-specific entry point, not a universal runner.

## Offline verification

```sh
pnpm test:bench
```

Tests cover the real selector and reporter with synthetic local records, plus downloader integrity and custody. They do not run models, benchmark downloads, graders or Docker readiness. See the [benchmark measurement rules](../docs/public-docs/production/benchmarking.md#measurement-rules).
