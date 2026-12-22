#!/usr/bin/env node
/**
 * Generate docs/public-docs/reference/exit-codes.md by RUNNING the built CLI.
 *
 *   node scripts/docs/generate-exit-codes-reference.mjs            # run every case, write the page
 *   node scripts/docs/generate-exit-codes-reference.mjs --check    # run every case, exit 1 if the page is stale
 *
 * Every row on the page is a command this script ran against `packages/cli/dist/index.js` (or the
 * `agent-harness` bin) in one scratch directory under os.tmpdir(): a fresh HOME, a fresh working
 * directory, no inherited environment (so no model credentials and no ambient Google credentials),
 * OMEGA_NO_UPDATE_CHECK=1 and OMEGA_OFFLINE=1. The cases share that working directory and run in
 * order, because later ones use what earlier ones wrote (the `omega init` scaffold, the release store).
 *
 * Each case names the exit code it expects and a piece of text its output must contain. If either
 * does not hold, the script prints every mismatch and exits 1 without writing the page: the notes on
 * the page were written for those codes, so a changed code needs a person to re-read the row.
 *
 * The page shows only what was asserted (the code and the matched text), so it does not depend on
 * process ids, timestamps or machine paths.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, finishOutputs, generatedBanner, inlineCode, parseGeneratorArgs, tableCell, writeOutput } from "./lib.mjs";

const SCRIPT = "generate-exit-codes-reference.mjs";
const PAGE = path.join(REPO_ROOT, "docs", "public-docs", "reference", "exit-codes.md");
const CLI_ENTRY = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
const HARNESS_ENTRY = path.join(REPO_ROOT, "packages", "agent-harness", "dist", "cli.js");
const CORE_ENTRY = path.join(REPO_ROOT, "packages", "core", "dist", "index.js");
const HARBOR_ENTRY = path.join(REPO_ROOT, "integrations", "harbor", "omega-entry.mjs");
const HARBOR_ARGS = ["--instruction-file", "instruction.txt", "--workdir", ".", "--model", "openai/z-ai/glm-5.3-flash", "--result", "omega-result.json"];
const HARBOR_RESULT = "omega-result.json";
const SPEC_FIXTURE = path.join(REPO_ROOT, "examples", "cookbook", "03-cli-spec-agent", "agent");
const SELF_IMPROVEMENT_TASK = path.join(REPO_ROOT, "examples", "self-improvement-benchmark");
const TIMEOUT_MS = 60_000;

/**
 * The sections, in page order. Each case:
 *   args      argv after the binary (defaults to `omega`)
 *   expect    the exit code it must return
 *   says      text the combined stdout+stderr must contain, or a RegExp it must match (shown on the page)
 *   note      what the row means; file:line citations are checked by scripts/check-public-docs.mjs
 *   env       extra environment for this case only
 *   input     text piped to stdin (shown as `printf '<text>' |` before the command); empty by default
 *   json      a predicate over the parsed stdout, for cases whose verdict is in the JSON
 *   errorClass  for a Harbor case, the code expected in the result file
 *   hidden    run it (it sets up a later case) but do not show it
 */
export const SECTIONS = [
  {
    title: "Basics",
    cases: [
      { args: ["--version"], expect: 0, says: /^\d+\.\d+\.\d+/m, note: "Prints the CLI version: three dot-separated numbers." },
      { args: ["help"], expect: 0, says: "Getting started:", note: "`omega --help` and `omega -h` print the same short help; `omega help --all` prints every public command, and `omega <command> --help` every option of one command." },
      { args: ["-h"], expect: 0, says: "Getting started:", note: "`-h` used to be an unknown command." },
      {
        args: ["no-such-command"],
        expect: 1,
        says: "Unknown command: no-such-command",
        note: "main() throws (`packages/cli/src/cli-main.ts:1594`), and the entry point prints the message to stderr and sets exit code 1 (`packages/cli/src/index.ts:213`). Every error a command throws ends the same way."
      },
      {
        args: ["valdate"],
        expect: 1,
        says: "Did you mean omega validate?",
        note: "An unknown command that is one or two keystrokes from a public command names it, and says where the commands are listed."
      },
      {
        args: ["serve"],
        expect: 1,
        says: "omega serve needs a bearer token",
        note: "`omega serve` serves a Studio project and never starts without a token from `--token-file` or `OMEGA_SERVE_TOKEN` (`packages/agent-server/src/serve/token.ts:82`)."
      },
      { args: ["serve", "--help"], expect: 0, says: "Serve a Studio project over /studio/v1", note: "Its own help, printed before it reads a token or binds a port (`packages/cli/src/serve-command.ts:208-210`)." },
      {
        args: ["deploy"],
        expect: 1,
        says: "omega deploy needs a target",
        note: "Choose `--local-docker` or `--control-plane <url> --token-file <path>` (`packages/cli/src/deploy-command.ts:865-868`)."
      },
      { args: ["doctor"], expect: 0, says: "omega doctor", note: "Exits 1 only when a check fails; warnings still exit 0 (`packages/cli/src/doctor/doctor-command.ts:258`). In the scratch HOME the one warning is `credentials: none connected`." }
    ]
  },
  {
    title: "Build, run and evaluate an agent spec",
    intro:
      "These cases use the spec and eval suite from [cookbook 03](../../../examples/cookbook/03-cli-spec-agent/README.md) (copied to `agent/`), a scaffold made by `omega init`, and a few broken files the script writes. Every model call is the CLI's built-in `echo` model.",
    cases: [
      { args: ["init", "-h"], expect: 0, says: "omega init [dir]", note: "Prints usage and writes nothing. `omega init <dir> --help` does the same." },
      { args: ["init", "support-desk", "--model", "echo"], expect: 0, says: "(28 files,", note: "Scaffolds a 28-file project in `support-desk/`." },
      {
        args: ["init", "remote-desk", "--sandbox", "remote", "--sandbox-provider", "nope"],
        expect: 1,
        says: "Invalid --sandbox-provider",
        note: "An unknown provider is refused before anything is written (`packages/cli/src/init-command.ts:1000-1001`)."
      },
      { args: ["validate", "--spec", "agent/omega.agent.json"], expect: 0, says: "AgentSpec valid", note: "A schema verdict only. `omega contract` is the full readiness check." },
      { args: ["validate", "--spec", "bad.agent.json"], expect: 1, says: "AgentSpec invalid", note: "The spec is missing required fields; each problem is listed with its JSON path." },
      {
        args: ["validate", "--spec", "missing.agent.json"],
        expect: 1,
        says: "omega validate: cannot read the agent spec missing.agent.json: no such file",
        note: "A file that cannot be read is an error thrown out of the command, so exit 1, not 2. Bare `omega validate` reads `omega.agent.json` from the working directory and fails the same way when it is missing; `omega run` names the file and `--spec` the same way."
      },
      { args: ["run", "--spec", "agent/omega.agent.json", "--input", "hello"], expect: 0, says: "Echo: hello", note: "One run on the echo model." },
      {
        args: ["eval", "--spec", "agent/omega.agent.json", "--suite", "agent/omega.eval.json"],
        expect: 0,
        says: "Eval suite: release-notes-gate",
        note: "Without `--fail-on-regression`, the exit code is 0 when every case passed and 1 otherwise (`evalSuiteExitCode` in `packages/cli/src/eval-ci-gate.ts`)."
      },
      { args: ["eval", "--spec", "agent/omega.agent.json", "--suite", "failing.eval.json"], expect: 1, says: "Eval suite: failing-suite", note: "A case failed its judge, so the suite did not pass." },
      {
        args: ["eval", "--spec", "agent/omega.agent.json", "--suite", "failing.eval.json", "--fail-on-regression"],
        expect: 1,
        says: "Eval suite: failing-suite",
        note: "A judged case failed."
      },
      {
        args: ["eval", "--spec", "agent/omega.agent.json", "--suite", "missing.eval.json", "--fail-on-regression"],
        expect: 2,
        says: "suite file not found: missing.eval.json",
        note: "With `--fail-on-regression`, a suite file that cannot be read is a configuration error and exits 2. Without the flag, the same command exits 1."
      },
      {
        args: ["contract", "--spec", "agent/omega.agent.json", "--policy", "release"],
        expect: 0,
        says: "Omega agent contract: degraded",
        note: "The exit code is `readiness.runnable ? 0 : 1` (`packages/cli/src/cli-main.ts:2166`). A `degraded` contract is still runnable, so it exits 0; read the output for its warnings."
      },
      {
        args: ["contract", "--spec", "support-desk/omega.agent.json", "--policy", "release"],
        expect: 1,
        says: "ERROR policy.tool_preview_stub $.tools[0]",
        note: "The release policy fails the scaffold for two reasons, and either one alone exits 1. Its tools are stubs declared in `omega.capabilities.json`, marked `preview` (`packages/core/src/project-capabilities.ts:136`), and the release policy refuses a preview tool with one `policy.tool_preview_stub` error each (`packages/core/src/agent-contract.ts:516`). It also hands off to `human-reviewer`, which no agent implements (`policy.handoff_unresolved`). Stub tools do not fail `omega contract` without `--policy` or with `--policy development`: the same scaffold with its handoff removed exits 0 under both."
      }
    ]
  },
  {
    title: "Releases",
    cases: [
      {
        args: ["release", "create", "--spec", "support-desk/omega.agent.json", "--policy", "release", "--contract-policy", "release", "--json"],
        expect: 1,
        says: '"status": "blocked"',
        json: (value) => value?.release?.status === "blocked",
        note: "**Exits 1 on a blocked release.** `release create` still records the release and prints its verdict, then returns 1 for a `blocked` record and 0 for any other (`packages/cli/src/release-command.ts:591`). A `review_required` record exits 0: gate on the record's `status`, or on `release promote`."
      },
      {
        args: ["release", "promote", "{blockedReleaseId}", "--environment", "production", "--promoted-by", "ci"],
        expect: 1,
        says: "blocked",
        note: "Promotion re-checks the record and the spec's contract, and refuses a blocked or `review_required` release with exit 1 (`packages/cli/src/release-command.ts:1433`)."
      },
      { args: ["release", "promote"], expect: 1, says: "Expected release id", note: "A missing argument here is exit 1, not 2." }
    ]
  },
  {
    title: "Workflows and workers",
    cases: [
      { args: ["workflow", "validate", "support-desk/omega.workflow.json"], expect: 0, says: "Validation: ready", note: "The scaffold's workflow is valid." },
      {
        args: ["workflow", "validate", "broken.workflow.json"],
        expect: 1,
        says: "Validation: blocked",
        note: "A graph with an error-severity issue (here `nodes` is not an array) exits 1; `--json` prints `{path, ok: false, issues}`."
      },
      {
        args: ["worker"],
        expect: 0,
        says: "Worker:",
        note: "With nothing queued, the worker exits at its first empty poll. Codes are defined in `packages/cli/src/worker-exit-code.ts:14`: 0 when every drained run finished, 1 for `--fail-on-idle` with nothing to drain, 2 when a drained run ended `failed`."
      },
      { args: ["worker", "--fail-on-idle"], expect: 1, says: "Worker:", note: "The same empty store, with idleness treated as an error." }
    ]
  },
  {
    title: "Other gates",
    cases: [
      {
        args: ["bench", "self-improvement-import", "si-run", "--task-dir", "{selfImprovementTask}", "--task-id", "fixture", "--metric-direction", "score:higher", "--out", "si-evidence.json", "--json"],
        expect: 0,
        says: "{",
        hidden: true
      },
      {
        args: ["bench", "self-improvement-gate", "si-evidence.json", "--metric", "score", "--min-score", "1"],
        expect: 1,
        says: "Self-improvement benchmark gate: failed",
        note: "The imported run's final `score` is 0.6, below `--min-score 1`. This used to exit 0 with `passed: false`."
      },
      { args: ["bench", "self-improvement-gate", "si-evidence.json", "--metric", "score", "--min-score", "0.5"], expect: 0, says: "Self-improvement benchmark gate: passed", note: "The same evidence against a lower bar." },
      {
        args: ["bench", "self-improvement-gate", "si-evidence.json", "--min-score", "1"],
        expect: 2,
        says: "--min-score/--max-score need --metric",
        note: "`--min-score` and `--max-score` bound the metric that `--metric` names, so without it the command refuses to run, with the usage-error code 2 (a missing evidence path exits 2 too). It used to ignore them and pass."
      },
      {
        args: ["skill", "verify", "signed-skill.json"],
        expect: 3,
        says: "signature present, NOT cryptographically verified",
        note: "**Exits 3: nothing checked the signature.** With `OMEGA_SKILL_SIGNING_KEY` unset and no `--public-key`, a signed artifact that passes the content checks says the signature was not verified and exits 3, so a pipeline cannot read it as a verified pass. The artifact here carries a made-up signature."
      },
      {
        args: ["skill", "verify", "signed-skill.json", "--allow-unverified"],
        expect: 0,
        says: "signature present, NOT cryptographically verified",
        note: "`--allow-unverified` accepts a signature no key checked, and exits 0."
      },
      {
        args: ["skill", "verify", "signed-skill.json"],
        env: { OMEGA_SKILL_SIGNING_KEY: "a-key-that-did-not-sign-this" },
        expect: 1,
        says: "BLOCKED",
        note: "The same artifact with `OMEGA_SKILL_SIGNING_KEY` set: the signature does not verify, so it is blocked."
      },
      { args: ["model", "smoke-suite"], expect: 0, says: "model provider smoke suite: passed", note: "The offline suite runs one check against the echo model." },
      {
        args: ["model", "smoke-suite", "--require-live"],
        expect: 1,
        says: "did not satisfy --require-live",
        note: "The echo check does not count as live, so the suite fails even though it prints `passed` first (`packages/cli/src/model-command.ts:520`)."
      }
    ]
  },
  {
    title: "Input errors that exit 2",
    intro:
      "Some commands separate a usage or input error (2) from a failure (1). This is per command, not a rule of the CLI: most usage errors exit 1. One kind is the same everywhere: a provider, backend or vendor name a command does not know exits 2 before any request, and the message names the closest known names when one is close and lists the known names. It shows the name given only when that name is a word within a typo of a known one; `omega code-worker` never shows it.",
    cases: [
      {
        args: ["society", "run", "--goal", "x", "--model", "echo", "--token-budget", "0"],
        expect: 2,
        says: "society run: --token-budget needs a whole number of tokens of at least 1",
        note: "`omega society run` refuses, before any model call, a `--token-budget` that is not a whole number of at least 1 and a `--cost-budget-usd` that is not a plain decimal amount above 0 (such as `1.5` tokens or `1e3` dollars). A run that its `--token-budget` or `--cost-budget-usd` stops exits 3, and `terminatedBy` names the budget, the amount used and the limit (`packages/cli/src/society-run-command.ts:88`)."
      },
      {
        args: ["society", "run", "--goal", "x", "--model", "echo", "--token-budget", "1.5"],
        expect: 2,
        says: "society run: --token-budget needs a whole number of tokens of at least 1",
        note: "A token budget with a fraction is refused, before any model call."
      },
      {
        args: ["society", "run", "--goal", "x", "--model", "echo", "--cost-budget-usd", "1e3"],
        expect: 2,
        says: "society run: --cost-budget-usd needs an amount in US dollars above 0",
        note: "An amount written with an exponent is refused, before any model call: the cost budget takes plain decimals, such as `0.50`."
      },
      { args: ["learn", "cohort", "--dataset", "missing.jsonl"], expect: 2, says: "cannot read dataset missing.jsonl", note: "A missing dataset file (`packages/cli/src/learn-command.ts:75`)." },
      { args: ["learn", "retention"], expect: 2, says: "Unknown learn subcommand: retention", note: "An unknown `learn` subcommand (`packages/cli/src/learn-command.ts:35`)." },
      {
        args: ["attribute", "--trace", "not-a-run-output.json"],
        expect: 2,
        says: "does not look like a run output",
        note: "`--trace` takes a RunOutput from the SDK, not a bare trace-event array (`packages/cli/src/attribute-command.ts:338`)."
      },
      {
        args: ["run", "--spec", "agent/omega.agent.json", "--polcy", "release"],
        expect: 2,
        says: "omega run: unknown flag --polcy (did you mean --policy?)",
        note: "`omega run` refuses a flag it does not read before anything runs, and names the nearest one it does when that is within two edits (three for a typed flag longer than eight characters). `--policy=release` is read as `--policy release` (`packages/cli/src/run-spec-file.ts:14-19`)."
      },
      {
        args: ["release", "list", "--stor", "releases.json"],
        expect: 2,
        says: "omega release list: unknown flag --stor (did you mean --store?)",
        note: "Every `omega release` subcommand checks its flags the same way, against the flags that subcommand reads; `omega release <subcommand> --help` lists every one of them, on its aliases too (`packages/cli/src/release-command.ts:242`)."
      },
      {
        args: ["release", "list", "--policy", "release"],
        expect: 2,
        says: "omega release list: unknown flag --policy.",
        note: "`--policy` is a flag of `release create`. A flag only another subcommand reads is refused like any unknown flag, so it is never dropped without a word."
      },
      {
        args: ["memory", "list", "--workspace=ws_1"],
        expect: 2,
        says: "omega memory list: unknown flag --workspace (did you mean --workspace-id?)",
        note: "`omega memory list` checks its flags the same way, so a mistyped tenant flag that starts with `--` lists nothing instead of every tenant's records (`packages/cli/src/memory-command.ts:198-201`)."
      },
      {
        args: ["release", "create", "--spec", "support-desk/omega.agent.json", "--policy"],
        expect: 2,
        says: "omega release create: --policy needs a value.",
        note: "A flag that takes a value needs one, in `omega run`, every `omega release` subcommand and `omega memory list`: given last, followed by a token that starts with `--` (another flag, or `--`), or written `--policy=` with nothing after the `=`, it exits 2 and nothing is written. An empty value, `--flag \"\"` or `--flag=`, is refused the same way. Give a value that starts with `--` as `--flag=--value`. A trailing `--policy` used to record the release under the `development` policy."
      },
      {
        args: ["a2a", "send", "--input", "hello", "--card", "http://127.0.0.1:9/card.json", "--agent-card", "http://127.0.0.1:9/other-card.json"],
        expect: 2,
        says: "A2A send takes --card or its alias --agent-card, not both: one of them would be dropped.",
        note: "`omega a2a` refuses a flag given with its alias, and a card URL beside a card file, before it reads a card or sends anything: one of the two values would be dropped. [A2A options](../integrations/protocols/a2a-options.md#where-the-agent-is-agentcardurl-agentcard-and-endpointurl) lists every alias."
      },
      {
        args: ["code-worker", "chat", "--provider", "opneai", "--task", "t"],
        expect: 2,
        says: "omega code-worker has no provider: the --provider name given (not shown), so nothing was run. Closest: openai.",
        note: "Refused as the command starts, before the sandbox root is made, and never run as another provider (`packages/cli/src/code-worker-equals-form.ts:133`, `packages/cli/src/code-worker-provider-names.ts:16-67`). The message ends with the way to reach another OpenAI-compatible endpoint."
      },
      {
        args: ["code-worker", "chat", "--provider=opneai", "--task", "t"],
        expect: 2,
        says: "omega code-worker does not read --provider=<value>",
        note: "The `=` form of `--provider` exits 2 like an unknown name; the `=` form of any other flag exits 1 (`packages/cli/src/code-worker-equals-form.ts:132-133`)."
      },
      {
        args: ["code-worker", "--provider=opneai"],
        expect: 2,
        says: "omega code-worker does not read --provider=<value>",
        note: "With no subcommand before it, the same refusal and exit code; it was `Unknown code-worker command` with exit 1 (`packages/cli/src/code-worker-equals-form.ts:129`)."
      },
      {
        args: ["code-worker", "--provider", "echo"],
        expect: 2,
        says: "omega code-worker takes --provider after a subcommand, so nothing was run. Give one of chat, continue, repl, mailbox-run or daemon first",
        note: "`--provider` and its name as two arguments with no subcommand, where the `=` refusal's advice leads; the name is never shown. It was `Unknown code-worker command` with exit 1 (`packages/cli/src/code-worker-equals-form.ts:129`, `packages/cli/src/code-worker-provider-names.ts:69-81`)."
      },
      {
        args: ["code-worker", "eval", "--provider", "echo"],
        expect: 2,
        says: "omega code-worker eval reads no --provider, so nothing was run: it scores a stored session and runs no model.",
        note: "`eval`, `evaluate` and `score` run no model, so they refuse `--provider` in any form (`--provider=<name>`, or no name after it) before anything is read, and never show the name. They ignored it, or read its name as the record id (exit 1). `status`, `brief`, `answer-supervisor-ask` and `proof` copy `--provider` into the commands they print (`packages/cli/src/code-worker-equals-form.ts:130-131`, `packages/cli/src/code-worker-provider-names.ts:92-109`)."
      },
      {
        args: ["worker", "--provider", "opneai", "--max-runs", "1"],
        expect: 2,
        says: 'Unsupported provider: "opneai" (--provider), so nothing was run. Closest: openai.',
        note: "`createProvider` throws the refusal (`packages/cli/src/cli-main.ts:7993`) and the entry point exits 2 for it (`packages/cli/src/cli-main.ts:10919-10924`). `omega eval` and the other commands that take `--provider` the same way do the same."
      },
      {
        args: ["model", "smoke", "--provider", "opneai"],
        expect: 2,
        says: "Unsupported model smoke provider: the provider name given (not shown), so nothing was run.",
        note: "`model conformance` and `model smoke-suite` refuse the same way; `smoke-suite` checks every check's provider before any check runs (`packages/cli/src/model-command.ts:382`, `packages/cli/src/model-command.ts:1032`)."
      },
      {
        args: ["models", "--provider", "opneai"],
        expect: 2,
        says: 'No provider "opneai". Closest: openai.',
        note: "A `--provider` the model catalog does not have, with `--json` too; the message then lists every provider id the catalog has (`packages/cli/src/model-catalog-list.ts:72-75`)."
      },
      {
        args: ["models", "--provider"],
        expect: 2,
        says: "omega models: --provider needs a provider id after it, such as openai, so nothing was listed. Known: anthropic, openai",
        note: "No id after `--provider`, or another flag next: nothing is listed, and every provider id the catalog has is named. It listed every provider, or read the next flag as an id (`packages/cli/src/model-catalog-list.ts:41-45`, `packages/cli/src/model-catalog-list.ts:66-69`)."
      },
      {
        args: ["login", "opneai", "--api-key", "--key", "placeholder"],
        expect: 2,
        says: /^Unsupported vendor 'opneai'\. Nothing was written; your stored credentials are unchanged\.\nClosest: openai\.$/m,
        note: "`--provider <name>` and `--provider=<name>` name the vendor alike; `auth logout` refuses the same way, `auth login` on stdout (`packages/cli/src/auth-command.ts:447-451`, `packages/cli/src/auth-command.ts:774-777`, `packages/cli/src/auth-command.ts:865-868`)."
      },
      {
        args: ["connect", "--provider", "opneai"],
        expect: 2,
        says: "Unsupported vendor 'opneai'.",
        note: "`omega connect` is `omega setup`; before anything is read or written (`packages/cli/src/setup-command.ts:192-196`, `packages/cli/src/connect/setup-provider-flag.ts:59`)."
      },
      {
        args: ["setup", "--provider", "openai"],
        expect: 2,
        says: "omega setup --provider openai asks for the openai key in a terminal, and there is none here, so nothing was stored. Store it with: omega login openai --api-key --key <key>",
        note: "A vendor that needs a key, with none stored or set and no terminal to ask for one. With no terminal, a vendor whose key is stored or set is reported ready and exits 0, and `ollama` and `lmstudio`, which need no key, exit 0 with nothing stored; with `--add` or `--force`, every vendor that needs a key exits 2 this way. In a terminal it asks for that vendor's key. `--json` and the headless flags refuse `--provider` with exit 2 first, naming the answers' `backend` (`packages/cli/src/connect/setup-provider-flag.ts:58-74`, `packages/cli/src/connect/setup-provider-flag.ts:88-106`)."
      },
      {
        args: ["setup", "--provider", "ollama", "--add"],
        expect: 2,
        says: "omega setup --provider ollama --add asks in a terminal for an optional key, and there is none here, so nothing was stored. ollama is a local model server and needs no key. Start the Ollama server (ollama serve)",
        note: "`ollama` and `lmstudio` with `--add` or `--force` and no terminal: nothing is stored, and the message says where `omega chat --backend <vendor>` looks for the server and names that command, never `omega login`. With neither flag they exit 0 with the same pointer (`packages/cli/src/connect/setup-provider-flag.ts:88-100`, `packages/cli/src/connect/setup-provider-flag.ts:113-120`)."
      },
      {
        args: ["run", "--spec", "agent/omega.agent.json", "--backend", "opneai", "--input", "hello"],
        expect: 2,
        says: 'Provider unavailable: no backend "opneai" (--backend), so nothing was run. Closest: openai.',
        note: "`omega web` and `omega mcp serve` refuse a `--backend` the same way. A vendor only Omega's own routes reach, such as `cohere`, still needs `--model` and exits 1 without it (`packages/cli/src/backend-provider.ts:49-57`)."
      },
      {
        args: ["web", "--prot", "0"],
        expect: 2,
        says: "omega web: an unrecognised option (argument 1).",
        note: "A flag `omega web` does not take, named only by its position, so a value glued to it is not shown; nothing is served. The `=` form of a flag it takes also names its two-argument form (`--backend=` exits 1 with its own message), and a stray word is named as typed (`packages/cli/src/web-command.ts:1710-1711`, `packages/cli/src/unrecognised-option.ts:22-29`)."
      },
      {
        args: ["run", "--spec", "agent/omega.agent.json", "--input", "hello", "--backend"],
        expect: 2,
        says: "omega run: --backend needs a value.",
        note: "A bare `--backend`, an empty value or a following flag is refused by the strict parser before provider resolution. A whitespace-only value reaches the provider's missing-vendor refusal (`packages/cli/src/run-spec-file.ts:14-19`, `packages/cli/src/backend-provider.ts:36`)."
      },
      {
        args: ["chat", "--backend", "opneai"],
        expect: 2,
        says: 'omega chat did not start: it has no backend "opneai" (--backend), so nothing was run. Closest: openai.',
        note: "Piped here, with empty input; an interactive start refuses the same way, before any session or setup mode, and so does a backend saved in the chat config (`packages/cli/src/chat-command/unknown-backend-refusal.ts:27-59`)."
      },
      {
        args: ["chat", "--backend", "opneai", "hello"],
        expect: 2,
        says: 'Omega can\'t chat yet: no backend named "opneai"',
        note: "A prompt given as an argument prints its one-turn card, which names the closest backend, and exits 2 (`packages/cli/src/chat-command/startup.ts:130-138`)."
      }
    ]
  },
  {
    title: "Chat and gateway launch",
    cases: [
      {
        args: ["chat", "--print", "hello"],
        expect: 1,
        says: "omega chat did not start: unknown flag --print",
        note: "Headless (piped) chat refuses unknown flags before any session starts (`packages/cli/src/chat-command/tui-routing.ts:215-223`)."
      },
      {
        args: ["chat", "--json", "hello"],
        expect: 1,
        says: "No model is connected, so this non-interactive run was not sent.",
        note: "A prompt given as an argument is one turn: with a model connected, chat prints one JSON turn record and exits 0. With no model connected, the prompt is not sent: stdout stays empty and stderr names `omega login <vendor> --api-key` and `omega chat --backend <vendor>`. Prompts piped to `--json` are refused the same way. Without `--json`, piped input and an interactive terminal get the labelled offline echo, and `--backend echo` still answers on purpose."
      },
      {
        args: ["chat", "--json", "--backend", "ollama", "--model", "qwen2.5:3b"],
        input: "hello\n",
        env: { OLLAMA_HOST: "127.0.0.1:9" },
        expect: 1,
        says: "omega-chat-turn-failure-recovery/v0",
        note: "Prompts piped to `omega chat --json` run one turn per line. A turn that fails (here no model server answers; a rejected key or a provider outage ends the same way) writes its JSON record with `error` and `recovery.status: \"failed\"`, the later lines still run, and the command exits 1 once input ends. A piped run whose every turn answers exits 0."
      },
      {
        args: ["chat", "--json", "--model", "openai:gpt-4o-mini", "hello"],
        expect: 1,
        says: "OPENAI_API_KEY",
        note: "`--model <vendor>:<model>` names the backend. With no key for it, chat prints a `setupRequired` JSON record that names the key, and exits 1 without answering."
      },
      {
        args: ["chat", "--json", "--model", "gpt-4o-mini", "hello"],
        expect: 1,
        says: "names no backend",
        note: "A model with no backend to run on is refused the same way; it is never answered by the echo model."
      },
      {
        args: ["gateway", "--platform", "slack"],
        expect: 1,
        says: "is not served by omega gateway",
        note: "The local gateway serves only `telegram`; `@omega/gateway` has Slack, WhatsApp and echo adapters for a webhook server you run yourself (`packages/cli/src/gateway/gateway-config.ts:42`)."
      }
    ]
  },
  {
    title: "Hosted-server commands",
    intro: "**Requires a hosted Omega server.** These commands sign in to, start or talk to an Omega server, which this repository does not include.",
    cases: [
      { args: ["account"], expect: 0, says: "omega account", note: "Bare `omega account` prints its help." },
      { args: ["os", "serve"], expect: 1, says: "omega os serve is not included in the public CLI", note: "The Omega OS daemon is part of the hosted Future AGI product. The other `omega os` subcommands talk to one over `--url` or `OMEGA_OS_URL`." },
      { args: ["personal", "start"], expect: 1, says: "omega personal start is not included in the public CLI", note: "`personal supervise`, service installation/planning, and recovery service flags refuse the same way. `personal health`, `personal recover`, and `personal service uninstall` are in the public CLI." },
      { args: ["account", "status"], expect: 1, says: "Not signed in", note: "No stored session (`packages/cli/src/account-command.ts:188`). When a server cannot be reached, `account` subcommands exit 2 and name the URL they tried." }
    ]
  },
  {
    title: "Erase a user's memory records",
    intro:
      "`omega memory erase` erases every record of one user, workspace or set of sessions as one request and writes one receipt per record; `omega memory delete <id> --erase` (alias `--verify`) erases one record with a receipt. The stores here are synthetic fixtures the generator writes: `erase-dana.json` holds two records of the owner `dana` with the same text, `erase-copy.json` holds one record of `dana` and a record with no owner in her session with the same text, `delete-erase.json` holds one unique record of `dana` and one shared (`global`) record, and `delete-copy.json` holds one record of `dana` and a record with no owner in her session with the same text.",
    cases: [
      {
        args: ["memory", "erase", "--user", "dana", "--store", "erase-dana.json", "--receipt-dir", "erase-receipts"],
        expect: 0,
        says: "2 erased, 2 verified · 2 receipts in erase-receipts/",
        note: "Both identical records are erased in one request, so both receipts read verified=true on the first pass; one receipt file per record in `--receipt-dir` (`packages/cli/src/memory-erase-command.ts:287`)."
      },
      {
        args: ["memory", "erase", "--user", "nobody", "--store", "erase-dana.json"],
        expect: 1,
        says: "0 records erased: no record in erase-dana.json matches (owner nobody).",
        note: "Refusal `MEMORY_ERASE_NO_RECORDS`: the cause, then `Next:`, on stderr. The answer is the same whether the named user has records in another org or none (`packages/cli/src/memory-erase-command.ts:199`)."
      },
      {
        args: ["memory", "erase", "--verify-receipts", "--store", "erase-dana.json", "--receipt-dir", "no-such-receipts"],
        expect: 1,
        says: "The receipt folder no-such-receipts does not exist or cannot be read. Nothing was re-checked.",
        note: "Refusal `MEMORY_ERASE_RECEIPT_DIR`: `--verify-receipts` re-checks every receipt in the folder against the store and exits 0 when all verify, 3 when one fails; a missing folder is refused before the store is read."
      },
      {
        args: ["memory", "erase", "--store", "erase-dana.json"],
        expect: 2,
        says: "omega memory erase needs a selector: --user, --workspace-id or --sessions. Nothing was erased.",
        note: "Refusal `MEMORY_ERASE_NO_SELECTOR`: a usage error, nothing is read or erased (`packages/cli/src/memory-erase-command.ts:180`)."
      },
      {
        args: ["memory", "erase", "--user", "dana", "--store", "erase-dana.json", "--tenancy", "multi-tenant"],
        expect: 2,
        says: "omega memory erase: unknown flag --tenancy.",
        note: "The shared `unknown-flag` refusal, as every `omega memory` command prints it: an unknown flag, such as `--tenancy`, `--all-tenants` or `--no-cascade`, is refused before the store is opened (`packages/cli/src/memory-erase-command.ts:143`)."
      },
      {
        args: ["memory", "erase", "--user", "dana", "--store", "erase-copy.json", "--receipt-dir", "erase-receipts"],
        expect: 3,
        says: "1 receipt(s) read verified=false: another record outside this request holds the same text",
        note: "Erased, with a receipt that reads verified=false: a record the erasure could own (here one with no owner in the same session) holds the same text outside the request. The command re-checks that receipt once after the set (`re-checked 1 receipt(s) after the set: 0 verified`) and names the record that holds the copy, by id. Erase it too, then re-check with `omega memory delete <id> --erase`. A record of another owner with the same text and no link to the erased record does not count. Exit 3 is a result, not a refusal (`packages/cli/src/memory-erase-command.ts:287`)."
      },
      {
        args: ["memory", "delete", "{deleteVerifiedId}", "--erase", "--store", "delete-erase.json"],
        expect: 0,
        says: "verified ✓",
        note: "`omega memory delete <id> --erase` (alias `--verify`) erases one record: the record was deleted and its receipt reads `verified: true` (`packages/cli/src/memory-command.ts:3905`)."
      },
      {
        args: ["memory", "delete", "no-such-id", "--erase", "--store", "delete-erase.json"],
        expect: 0,
        says: "memory no-such-id not found (already absent) — verified erased",
        note: "An id that is already gone: the receipt reads `verified: true` (`found: false`, `deleted: false`), so the command exits 0. Re-running `omega memory delete <id> --erase` after an erase re-checks or rewrites the receipt and exits 0 (`packages/cli/src/memory-command.ts:3905`)."
      },
      {
        args: ["memory", "delete", "{deleteSharedId}", "--erase", "--org-id", "acme", "--owner-id", "dana", "--store", "delete-erase.json"],
        expect: 1,
        says: "NOT erased · this tenant may delete no record with this id, so nothing was erased",
        note: "Nothing erased and not verified (`deleted: false`, `verified: false`): the tenant view of `acme`/`dana` keeps a shared record. A hard-linked store file reads the same way. Exit 1, as for `omega memory erase` when nothing is erased (`packages/cli/src/memory-command.ts:3906`)."
      },
      {
        args: ["memory", "delete", "{deleteCopyId}", "--erase", "--store", "delete-copy.json"],
        expect: 3,
        says: "VERIFY FAILED ✗",
        note: "The record was deleted (`deleted: true`) and its receipt reads `verified: false`: here a record with no owner in the same session holds the same text. A link left by `--no-cascade` and an original file that is kept read the same way. Exit 3 is a result to act on, not a refusal (`packages/cli/src/memory-command.ts:3906`)."
      }
    ]
  },
  {
    title: "Delete one memory block",
    intro:
      "`omega memory block delete` erases one memory block, redacts its text from the operation log, reads the store back and prints one receipt line. The block is named by id or by `--label`. `omega memory erase --blocks` does the same for every block the user owns or the workspace holds, with one receipt per block. The store here is a synthetic fixture the generator writes: `block-goal.json` holds one block labelled `goal` in the workspace `dana`.",
    cases: [
      {
        args: ["memory", "block", "delete", "--label", "goal", "--workspace-id", "dana", "--store", "block-goal.json"],
        expect: 0,
        says: "erased (workspace/goal) · audit redacted=",
        note: "Erased, and the receipt reads verified ✓ (`packages/cli/src/memory-command.ts:3831`). The receipt line holds the short block id, the scope and label, and the number of log entries redacted and not the block text."
      },
      {
        args: ["memory", "block", "delete", "--label", "goal", "--workspace-id", "dana", "--store", "block-goal.json"],
        expect: 1,
        says: "block not erased: no block labelled goal in workspace dana was found.",
        note: "Refusal `MEMORY_BLOCK_NOT_FOUND`: the cause, then `Next:`, on stderr. The answer is the same for a block in another workspace and for no block. A label that names several blocks is refused as `MEMORY_BLOCK_LABEL_AMBIGUOUS`, also exit 1."
      }
    ]
  },
  {
    title: "Known exit-0 results that are not a success",
    intro:
      "Read the output, not only the exit code, for this one. It is an open defect.",
    cases: [
      {
        args: ["memory", "delete", "no-such-id"],
        expect: 0,
        says: "memory no-such-id not found",
        note: "Deleting an id that does not exist exits 0 (`packages/cli/src/memory-command.ts:840-841`); `--json` reports `deleted: false`. `omega memory link delete` behaves the same."
      }
    ]
  },
  {
    title: "The agent-harness bin",
    intro: "`agent-harness` is the `@omega/agent-harness` package's own bin, run here as `node packages/agent-harness/dist/cli.js`.",
    cases: [
      { bin: "agent-harness", args: ["--help"], expect: 0, says: "usage: agent-harness", note: "Help goes to stdout with exit 0." },
      { bin: "agent-harness", args: ["no-such-command"], expect: 2, says: "usage: agent-harness", note: "An unknown command prints usage to stderr and exits 2; a thrown error exits 1 (`packages/agent-harness/src/cli.ts:356-357`)." },
      {
        bin: "agent-harness",
        args: ["run", "x", "--model", "echo", "--max-turns", "0"],
        expect: 2,
        says: '--max-turns expects a positive integer, got "0"',
        note: "A `--max-turns` that is not a positive integer (`0`, `-5`, `3abc`) exits 2 before the agent is built; `0` used to run a task that ended `budget_exhausted` with no model call."
      }
    ]
  },
  {
    title: "Harbor route switches",
    intro: "For a Harbor usage error caused by a route switch, check `errorClass` in the result file. The generator runs `omega-entry.mjs` without credentials; each case stops before loading a provider.\n\nTo check the effective window and replay settings for a resolved route, see [What a Harbor run used (route audit)](../components/benchmarking-options.md#what-a-harbor-run-used-route-audit).",
    cases: [
      { bin: "omega-entry.mjs", args: [...HARBOR_ARGS, "--window", "0"], expect: 2,
        says: "Harbor window expects on, off or a positive safe integer.", errorClass: "invalid_harbor_window", note: "The window is zero." },
      { bin: "omega-entry.mjs", args: [...HARBOR_ARGS, "--window", "on"], env: { OMEGA_HARBOR_WINDOW: "off" }, expect: 2,
        says: "Harbor window switches disagree.", errorClass: "conflicting_harbor_window", note: "The flag and environment disagree." },
      { bin: "omega-entry.mjs", args: [...HARBOR_ARGS, "--replay-reasoning", "maybe"], expect: 2,
        says: "Harbor reasoning replay expects on or off.", errorClass: "invalid_harbor_replay", note: "The replay value is not supported." },
      { bin: "omega-entry.mjs", args: [...HARBOR_ARGS, "--replay-reasoning", "on"], env: { OMEGA_HARBOR_REPLAY_REASONING: "off" }, expect: 2,
        says: "Harbor reasoning replay switches disagree.", errorClass: "conflicting_harbor_replay", note: "The flag and environment disagree." }
    ]
  }
];

/**
 * What each exit code means for a command as a whole, one sentence per code, for the command's page in
 * the API reference (scripts/reference/cli/extract.mjs). The cases above prove that a code happens; a
 * case's `note` is a maintainer note about the one run it checks (with source citations), so it is not
 * the row a reader needs. Keys are `omega` (the CLI itself and the codes every command shares), a public
 * family name, or a bin name. Every code a case expects for a command needs a sentence here, or the
 * extractor reports `exit-code-unauthored`. A code that no case runs is listed only after reading the
 * command's source; the sentences name no ticket, source path or repository.
 */
export const COMMAND_EXIT_CODES = {
  omega: {
    0: "The command succeeded.",
    1: "The command failed or was not recognized. The error message is printed on standard error."
  },
  a2a: {
    0: "The command succeeded: the help or the card URL was printed, the agent answered, the `auth-profile` check or the `verify-card` signature check passed, or `push verify-payload` accepted the delivery or acknowledged one it had already seen.",
    1: "The command failed: the card could not be fetched or was refused, the agent returned an error, the `auth-profile` check, the `verify-card` signature check or its alert dispatch failed, or `push verify-payload` refused the delivery. Every other usage error, such as an unknown subcommand, no card or endpoint, or a flag that would do nothing, also exits 1.",
    2: "A flag was given with its alias, such as `--card` with `--agent-card`, or a card URL beside a card file. The message names both flags, and nothing is read or sent."
  },
  chat: {
    0: "The session ended normally, or a prompt given as an argument was answered.",
    1: "Chat did not start or did not answer: piped (headless) chat got a flag it does not accept, or the chosen model has no key or no backend to run on. Flags are checked before a session starts.",
    2: "The backend, from `--backend` or the saved chat config, is a name chat does not know, or a `--provider` was given (chat takes `--backend`). Nothing runs. A `--provider` that names a backend gets the `--backend` to give instead; otherwise the closest backends are named when one is close, and the backends chat knows are listed (a one-shot card shows the first few and how many there are)."
  },
  contract: {
    0: "The agent is runnable under the policy. A `degraded` contract still exits 0, so read its warnings.",
    1: "The agent is not runnable under the policy, or the spec could not be read. Each error names the rule and the JSON path it applies to."
  },
  deploy: {
    1: "The deployment did not start or failed, for example because no target was given. Choose `--local-docker`, or `--control-plane <url>` with `--token-file <path>`."
  },
  doctor: {
    0: "No check failed. Warnings, such as no connected credentials, still exit 0.",
    1: "At least one check failed.",
    2: "An unknown flag or an unexpected argument. The usage is printed on standard error."
  },
  "code-worker": {
    2: "A usage error, such as a `--provider` name it does not know or one with no name after it (the message lists the known provider names, and the closest when one is close), or `--provider=<name>`, after a subcommand other than `eval` or in its place (the message asks for `--provider <name>` as two arguments), or `--provider <name>` in a subcommand's place (the message lists the subcommands that read it), or any `--provider` given to `eval`, which runs no model (in any form and with any name, the message names the subcommands that run one). Nothing runs."
  },
  eval: {
    0: "Every case in the suite passed, or `runs compare` completed without `--fail-on-regression` or found neither regressions nor errored cases.",
    1: "A judged case failed or `runs compare` found a regression with `--fail-on-regression`. Without that flag, this also covers an errored run, an unreadable suite, or an unknown run ID.",
    2: "A bad flag, a `--provider` kind it does not build (nothing runs; the closest kinds are named when one is close, and every kind it builds is listed), invalid `runs compare` arguments or a JUnit report that could not be written. With `--fail-on-regression`, this also covers an unreadable suite or store, or an unknown run ID.",
    3: "With `--fail-on-regression`, a case errored and no judged case failed (or, for `runs compare`, no case regressed)."
  },
  gateway: {
    1: "The gateway could not start, or a management subcommand failed. The local gateway supports only the `telegram` platform."
  },
  init: {
    0: "The project was created, or the help was printed and nothing was written.",
    1: "An option is invalid, such as an unknown `--sandbox-provider`, or the project could not be written. Options are checked before anything is written."
  },
  login: {
    2: "The vendor named is not one Omega knows. Nothing is written; the closest vendors are named when one is close, and every vendor Omega supports is listed."
  },
  mcp: {
    2: "For `mcp serve`: bad arguments, such as a `--backend` name no command knows or none after it, or a flag it does not take, which the message names only by its position (`serve` is argument 1); for the `=` form of a flag it takes, the message also names that flag's two-argument form. Nothing is served."
  },
  memory: {
    0: "The command succeeded. A plain `memory delete` of an id that does not exist also exits 0, and `--json` reports `deleted: false`. For `memory delete <id> --erase` (`--verify`): the receipt reads verified=true, an id that is already gone included. For `memory erase`: at least one record matched and every receipt reads verified=true, a receipt that read verified=false on the first pass counted after its one re-check. For `memory block delete`: the block was erased and its receipt reads verified=true.",
    1: "For `memory delete <id> --erase` (`--verify`): nothing was erased and the receipt reads verified=false (`deleted: false`: a record a tenant view kept or refused, or a hard-linked store file). For `memory erase`: no record matched the selection (`MEMORY_ERASE_NO_RECORDS`; nothing erased), the receipt folder cannot be written (`MEMORY_ERASE_RECEIPT_DIR`; nothing erased), or the erase failed. For `memory erase --verify-receipts`: the receipt folder is missing or holds no receipt (`MEMORY_ERASE_RECEIPT_DIR`) or the store is missing (`MEMORY_ERASE_STORE`); nothing is re-checked. For `memory block delete`: no block matched (`MEMORY_BLOCK_NOT_FOUND`) or a label names several blocks (`MEMORY_BLOCK_LABEL_AMBIGUOUS`); nothing is erased.",
    2: "`memory list` got a flag it does not read. Nothing is listed, and the message names the nearest flag it does read when one is within two edits (three for a typed flag longer than eight characters). `memory erase` got no selector, a flag it does not read, `--transcripts` with `--org-id` (a saved chat session carries no org), or `--verify-receipts` beside a selector or an erase option; nothing is erased.",
    3: "`memory delete <id> --erase` (`--verify`) deleted the record and its receipt reads verified=false. `memory erase` erased the records (and, with `--blocks`, the blocks, and with `--transcripts`, the saved chat sessions), and at least one receipt reads verified=false after its one re-check: a record outside the request holds the same text, or a stored row holds an erased session's transcript. `memory erase --verify-receipts` re-checked the receipt folder and at least one receipt failed: its id is in the store again, or a record or operation-log entry holds its text. `memory block delete` erased the block and its receipt reads verified=false."
  },
  model: {
    0: "The command succeeded. For `smoke-suite`, the suite passed.",
    1: "The command failed, or `smoke-suite` did not pass. With `--require-live`, the suite also fails unless a required check passed against a live model; the offline echo check does not count.",
    2: "A provider kind it does not build (`smoke`, `conformance`, `smoke-suite`), or a `--provider` the model catalog does not have or no id after it (`omega models`). Nothing runs; the closest names are given when one is close, and the known names are listed: every kind the smoke commands build, or every provider id the catalog has."
  },
  release: {
    0: "The command succeeded. `release create` exits 0 for every record that is not `blocked`, including `review_required`, so gate on the record's `status` or on `release promote`.",
    1: "The command failed: `release create` recorded a `blocked` release, `release promote` refused a `blocked` or `review_required` release, or a required argument such as the release id is missing.",
    2: "A flag the subcommand does not read, including one only another `release` subcommand reads. Nothing runs or is recorded, and the message names the nearest flag that subcommand reads when one is within two edits (three for a typed flag longer than eight characters)."
  },
  run: {
    0: "The run finished.",
    1: "The run failed, or the spec could not be read.",
    2: "A flag `omega run` does not read. Nothing runs, and the message names the nearest flag when one is within two edits (three for a typed flag longer than eight characters). `--flag=value` is read as `--flag value` for a flag that takes a value. An unknown `--backend` is refused before any request with the closest when one is close and the list of known backends; a bare or empty `--backend`, or a following flag, prints `omega run: --backend needs a value.` A whitespace-only value asks for a vendor, such as `openai`."
  },
  serve: {
    0: "The help was printed. `omega serve --help` reads no token and binds no port.",
    1: "The server did not start, for example because no bearer token was given in `--token-file` or `OMEGA_SERVE_TOKEN`."
  },
  web: {
    2: "A flag it does not take, which the message names only by its position (the first argument after `web` is argument 1), a stray word, or a `--backend` name no command knows. Nothing is served."
  },
  setup: {
    2: "A `--provider` that names no vendor, or no name after it: nothing is read or written, and for a name, the closest vendors are named when one is close and every vendor Omega supports is listed. Or `--provider <vendor>` where its setup cannot run: with no terminal to ask for its key (the message names `omega login <vendor> --api-key --key <key>`), which is a vendor that needs a key and has none stored or set, or any vendor that needs a key with `--add` or `--force`; `ollama` and `lmstudio` with `--add` or `--force` and no terminal (the message says how to start the server and run `omega chat --backend <vendor>`); or, checked first, with `--json` or a headless flag (the message names the answers' `backend`). With no terminal and neither flag, a ready vendor, `ollama` and `lmstudio` exit 0."
  },
  skill: {
    0: "The command succeeded. For `verify`, the artifact passed every check and a key verified its signature, or it is unsigned under `--no-require-signature`, or unverified under `--allow-unverified`.",
    1: "`verify` blocked the artifact: it is unsigned, its signature does not match, a scan failed or its manifest is missing. An unknown subcommand also exits 1.",
    2: "A usage error: no artifact path, a file that cannot be read or is not JSON, the wrong protocol, or a `--public-key` that is not an Ed25519 public key.",
    3: "`verify` passed the checks, but no key verified the signature: there is no `OMEGA_SKILL_SIGNING_KEY` and no `--public-key`."
  },
  society: {
    0: "`run` delivered its result, `form` formed a society or printed a blocked plan, or `optimize` printed a proposal.",
    1: "An unknown subcommand, or a `run` that stopped without its result or, on `elastic`, left a part of the goal uncovered.",
    2: "A usage error: an unknown flag, a missing or unreadable file, a file that is not the expected JSON, a bad value, no model to run on, or a `run` budget the model cannot measure (`--cost-budget-usd` on a model with no price, `--token-budget` on a model that reports no token usage). Also an unformed `form`.",
    3: "A `run` that its `--token-budget` or `--cost-budget-usd` stopped. `terminatedBy` names the budget, the amount used and the limit."
  },
  validate: {
    0: "The spec is valid against the schema.",
    1: "The spec is invalid or cannot be read. Each problem is listed with its JSON path."
  },
  worker: {
    0: "Every run the worker drained finished, or nothing was queued.",
    1: "Nothing was queued and `--fail-on-idle` was set, or the worker itself failed.",
    2: "At least one drained run ended `failed`, and the receipt names which; or `--provider` names a kind it does not build, and nothing runs."
  },
  workflow: {
    0: "The command succeeded. For `validate`, the workflow has no error.",
    1: "The command failed. For `validate`, the workflow has an error-severity issue; for `run`, the run failed."
  },
  "agent-harness": {
    0: "The command succeeded, or the help was printed.",
    1: "The command failed. The error is printed on standard error.",
    2: "The command is missing or not recognized. The usage is printed on standard error."
  },
  account: {
    0: "The help was printed, or the subcommand succeeded.",
    1: "The subcommand needs a signed-in session and none is stored (`Not signed in`)."
  },
  attribute: {
    2: "`--trace` is not a run output: it takes a RunOutput from the SDK, not a bare trace-event array. Nothing is attributed."
  },
  bench: {
    0: "The command succeeded. For `self-improvement-gate`, the evidence's metric is within the `--min-score` or `--max-score` bound.",
    1: "`self-improvement-gate`: the evidence's metric misses the `--min-score` or `--max-score` bound.",
    2: "A usage error, such as `--min-score` or `--max-score` without `--metric`, or a missing evidence path. Nothing runs."
  },
  learn: {
    2: "A usage error: a `learn` subcommand it does not know, or a dataset file it cannot read. Nothing runs."
  },
  os: {
    1: "`omega os serve` is not in the public CLI: the Omega OS daemon is part of the Future AGI service. The other `omega os` subcommands talk to one over `--url` or `OMEGA_OS_URL`."
  },
  personal: {
    1: "`personal start`, `personal supervise` and `personal service` are not in the public CLI. `personal health` and `personal recover` are."
  }
};

/** The files the cases read, written into the scratch working directory before anything runs. */
async function writeFixtures(cwd) {
  cpSync(SPEC_FIXTURE, path.join(cwd, "agent"), { recursive: true });
  const json = (name, value) => writeFileSync(path.join(cwd, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
  json("bad.agent.json", { id: "incomplete" });
  json("failing.eval.json", {
    id: "failing-suite",
    name: "A suite the echo model cannot pass",
    cases: [{ id: "wants-a-word-echo-never-says", input: "hello", judges: [{ kind: "output.contains", params: { text: "goodbye" } }] }]
  });
  json("broken.workflow.json", { id: "broken", name: "Broken", nodes: {}, edges: [] });
  json("not-a-run-output.json", []);
  // A two-generation self-improvement run whose final score is 0.6 (the fixture a regression test uses).
  for (const [generation, score] of [["gen_1", 0.5], ["gen_2", 0.6]]) {
    const dir = path.join(cwd, "si-run", generation);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "results.json"), `${JSON.stringify({ score })}\n`, "utf8");
    writeFileSync(path.join(dir, "target_agent.py"), "def solve(x):\n    return x\n", "utf8");
  }
  writeFileSync(path.join(cwd, "si-run", "gen_2", "improvement.md"), "tightened the explanation\n", "utf8");
  // The stores the memory erase cases read (synthetic records, written through the store so each file has its own data key).
  const { FileMemoryStore } = await import(CORE_ENTRY);
  const eraseRecord = (fields) => ({ scope: "session", tags: [], importance: 0.5, metadata: {}, ...fields });
  const danaStore = new FileMemoryStore(path.join(cwd, "erase-dana.json"));
  await danaStore.put(eraseRecord({ ownerId: "dana", sessionId: "dana-1", content: "Dana's synthetic locker code is 1123." }));
  await danaStore.put(eraseRecord({ ownerId: "dana", sessionId: "dana-2", content: "Dana's synthetic locker code is 1123." }));
  const copyStore = new FileMemoryStore(path.join(cwd, "erase-copy.json"));
  await copyStore.put(eraseRecord({ ownerId: "dana", sessionId: "dana-1", content: "Dana's synthetic bike shed is blue." }));
  await copyStore.put(eraseRecord({ sessionId: "dana-1", content: "Dana's synthetic bike shed is blue." }));
  const deleteStore = new FileMemoryStore(path.join(cwd, "delete-erase.json"));
  const deleteVerified = await deleteStore.put(eraseRecord({ ownerId: "dana", sessionId: "dana-1", content: "Dana's synthetic boat is red." }));
  const deleteShared = await deleteStore.put({ scope: "global", content: "The synthetic team handbook is on the shelf.", importance: 0.5, tags: [], metadata: {} });
  const deleteCopyStore = new FileMemoryStore(path.join(cwd, "delete-copy.json"));
  const deleteCopy = await deleteCopyStore.put(eraseRecord({ ownerId: "dana", sessionId: "dana-2", content: "Dana's synthetic tent is green." }));
  await deleteCopyStore.put(eraseRecord({ sessionId: "dana-2", content: "Dana's synthetic tent is green." }));
  // The store the memory block delete cases read: one synthetic block, written through the store.
  const blockStore = new FileMemoryStore(path.join(cwd, "block-goal.json"));
  await blockStore.createBlock({ label: "goal", content: "Dana's synthetic goal is to learn to sail.", scope: "workspace", workspaceId: "dana" });
  // A skill artifact with provenance but a made-up signature: content checks pass, a key check cannot.
  const { defineSkillArtifact } = await import(CORE_ENTRY);
  json(
    "signed-skill.json",
    defineSkillArtifact(
      {
        name: "formatter",
        version: "1.0.0",
        description: "Formats source files.",
        instructions: "Run the formatter and return a diff.",
        tools: [{ name: "format_file", description: "Format a single file.", inputSchema: { type: "object" } }]
      },
      { allowedTools: ["format_file"] },
      { signature: "not-a-real-signature", keyFingerprint: "key:example", fingerprint: "fp:example" }
    )
  );
  return { deleteVerifiedId: deleteVerified.id, deleteCopyId: deleteCopy.id, deleteSharedId: deleteShared.id };
}

function baseEnv(home, tmp) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmp,
    NO_COLOR: "1",
    TERM: "dumb",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_OFFLINE: "1",
    // Keep Node runtime warnings (ExperimentalWarning on Node 22) out of the checked output.
    NODE_NO_WARNINGS: "1"
  };
}

/** Whether the output shows what a case says it prints: a substring, or a match for a RegExp. */
export function saysMatches(says, output) {
  return says instanceof RegExp ? says.test(output) : output.includes(says);
}

function saysLabel(says) {
  return says instanceof RegExp ? String(says) : JSON.stringify(says);
}

function display(testCase) {
  const bin = testCase.bin === "omega-entry.mjs" ? "node integrations/harbor/omega-entry.mjs" : testCase.bin ?? "omega";
  return [bin, ...testCase.args].join(" ");
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Run every case in order in one scratch directory. Returns the observations and any mismatches. */
export async function runCases(sections = SECTIONS) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-exit-codes-"));
  const home = path.join(root, "home");
  const cwd = path.join(root, "cwd");
  const tmp = path.join(root, "tmp");
  for (const dir of [home, cwd, tmp]) mkdirSync(dir, { recursive: true });
  const values = { selfImprovementTask: SELF_IMPROVEMENT_TASK };
  const problems = [];
  try {
    Object.assign(values, await writeFixtures(cwd));
    for (const section of sections) {
      for (const testCase of section.cases) {
        const args = testCase.args.map((arg) => arg.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? `{${key}}`));
        const entry = testCase.bin === "omega-entry.mjs" ? HARBOR_ENTRY : testCase.bin === "agent-harness" ? HARNESS_ENTRY : CLI_ENTRY;
        const resultFile = path.join(cwd, HARBOR_RESULT);
        if (testCase.errorClass) rmSync(resultFile, { force: true });
        const run = spawnSync(process.execPath, [entry, ...args], {
          cwd,
          env: { ...baseEnv(home, tmp), ...(testCase.env ?? {}) },
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          input: testCase.input ?? ""
        });
        const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
        const observed = { status: run.status, signal: run.signal };
        testCase.observed = observed;
        const label = display(testCase);
        if (run.status !== testCase.expect) {
          problems.push(`${label}: exited ${run.status}${run.signal ? ` (${run.signal})` : ""}, expected ${testCase.expect}\n    ${output.trim().split("\n").slice(0, 4).join("\n    ")}`);
        }
        if (!saysMatches(testCase.says, output)) {
          problems.push(`${label}: output does not contain ${saysLabel(testCase.says)}\n    ${output.trim().split("\n").slice(0, 4).join("\n    ")}`);
        }
        if (testCase.errorClass) {
          const result = existsSync(resultFile) ? parseJson(readFileSync(resultFile, "utf8")) : undefined;
          if (result?.errorClass !== testCase.errorClass || result?.status !== "failed" || run.stderr !== `omega: ${testCase.says}\n`) {
            problems.push(`${label}: expected ${testCase.errorClass} in the failed result and one matching stderr line`);
          }
        }
        if (testCase.json) {
          const value = parseJson(run.stdout);
          if (!testCase.json(value)) problems.push(`${label}: the JSON on stdout does not satisfy the case's check`);
          if (value?.release?.id) values.blockedReleaseId = value.release.id;
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return { problems };
}

function renderPage(sections) {
  const out = [];
  out.push("# Exit codes", "");
  out.push(generatedBanner(SCRIPT, "It runs every command below and refuses to write the page if a code or output changed."), "");
  out.push(
    "What `omega` returns to your shell or CI job. Every row is a command the generator ran against the built CLI (`node packages/cli/dist/index.js`) in a scratch directory: an empty HOME, no model credentials, `OMEGA_NO_UPDATE_CHECK=1` and `OMEGA_OFFLINE=1`. Model calls use the built-in `echo` model. **What it printed** is text the output was checked to contain, or a pattern it was checked to match.",
    ""
  );
  out.push("## The convention", "");
  out.push(
    "- **0**: the command did what you asked. For a gate (`eval`, `contract`, `release promote`, `bench … gate`), the gate passed.",
    "- **1**: the command failed, refused, or its gate did not pass. Any error thrown out of a command also ends here: the entry point prints the message to stderr and sets exit code 1 (`packages/cli/src/index.ts:213`). `omega chat --json` with prompts piped to it exits 1 when any of its turns failed, after it has run every line.",
    "- **2**: a usage or input error for `learn`, `attribute`, `account`, `bench self-improvement-gate` and the `agent-harness` bin, or a usage or configuration error for `eval` and `eval runs compare` with `--fail-on-regression`. `worker` uses 2 for a failed run or an invalid `--max-turns`. `run`, `release`, `memory list` and `memory erase` use 2 for an unknown flag or a flag missing its value; `memory erase` also for no selector. Any command uses 2 for an unknown provider, backend or vendor name; `a2a` also uses it for a flag given with its alias or a card URL beside a card file. [Harbor](#harbor-route-switches) uses it for invalid or conflicting route switches. Most other usage errors exit 1.",
    "- **3**: `omega deploy stop` or `omega deploy start` with `--local-docker`, when the live revision's container is missing (removed by hand with `docker rm`, for example). Nothing changed; the message gives the redeploy command, then the start command to run after it. Also an errored run for `eval` and `eval runs compare` with `--fail-on-regression`, if no case failed or regressed, respectively. For `omega memory erase` (with `--blocks`, its blocks too), `omega memory delete <id> --erase` (alias `--verify`) and `omega memory block delete`, the records, record or block were erased and at least one receipt reads verified=false.",
    "",
    "Some commands exit 0 even though the result is negative. They are marked **Exits 0** below. For those, check the output (use `--json` where the command has it), not the exit code.",
    ""
  );
  for (const section of sections) {
    const visible = section.cases.filter((testCase) => !testCase.hidden);
    if (visible.length === 0) continue;
    out.push(`## ${section.title}`, "");
    if (section.intro) out.push(section.intro, "");
    out.push("| Command | Exit | What it printed | Notes |", "| --- | --- | --- | --- |");
    for (const testCase of visible) {
      const shown = display(testCase)
        .replace("{blockedReleaseId}", "<release-id>")
        .replace("{selfImprovementTask}", "examples/self-improvement-benchmark")
        .replace("{deleteVerifiedId}", "<memory-id>")
        .replace("{deleteCopyId}", "<memory-id>")
        .replace("{deleteSharedId}", "<memory-id>");
      const envPrefix = testCase.env ? Object.entries(testCase.env).map(([key, value]) => `${key}=${value} `).join("") : "";
      const pipedPrefix = testCase.input ? `printf '${testCase.input.replace(/\n/g, "\\n")}' | ` : "";
      const printed = testCase.says instanceof RegExp ? `matches ${inlineCode(testCase.says.source)}` : inlineCode(testCase.says);
      const note = testCase.errorClass ? `${inlineCode(testCase.errorClass)}: ${testCase.note}` : testCase.note ?? "";
      out.push(`| ${tableCell(inlineCode(pipedPrefix + envPrefix + shown))} | ${testCase.expect} | ${tableCell(printed)} | ${tableCell(note)} |`);
    }
    out.push("");
  }
  out.push("## Re-run the check", "");
  out.push(
    "The generator runs every case again and compares. With `--check` it writes nothing and exits 1 if the page is out of date; in either mode it exits 1, and names the case, if a command returned a different code or printed something else. Build first (`pnpm build`), because it runs `packages/*/dist`.",
    ""
  );
  out.push("<!-- verified-by: scripts/docs/generate-exit-codes-reference.mjs -->", "```bash", "node scripts/docs/generate-exit-codes-reference.mjs --check", "```", "");
  out.push(
    "Related: the [CLI reference](cli.md) lists every public command, and [cookbook 03](../../../examples/cookbook/03-cli-spec-agent/README.md) and [cookbook 54](../../../examples/cookbook/54-ci-release-gate/README.md) wire these codes into a CI gate.",
    ""
  );
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
}

async function main() {
  const options = parseGeneratorArgs(process.argv.slice(2));
  for (const required of [CLI_ENTRY, HARNESS_ENTRY, CORE_ENTRY]) {
    if (!existsSync(required)) {
      process.stderr.write(`${SCRIPT}: ${path.relative(REPO_ROOT, required)} is missing; run pnpm build first\n`);
      process.exit(2);
    }
  }
  const { problems } = await runCases(SECTIONS);
  if (problems.length > 0) {
    process.stderr.write(`${SCRIPT}: ${problems.length} case(s) did not behave as the page says:\n  ${problems.join("\n  ")}\n`);
    process.stderr.write(`${SCRIPT}: the page was not written. Re-read those rows, update SECTIONS, and run again.\n`);
    process.exitCode = 1;
    return;
  }
  const cases = SECTIONS.flatMap((section) => section.cases);
  const outputs = [writeOutput(PAGE, renderPage(SECTIONS), options)];
  finishOutputs(SCRIPT, outputs, options, `${cases.length} commands run, ${cases.filter((testCase) => !testCase.hidden).length} shown, every exit code and output as expected`);
}

if (process.argv[1]?.endsWith(SCRIPT)) await main();
