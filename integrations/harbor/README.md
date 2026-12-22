# Omega installed agent for Harbor

This adapter runs one Omega task **inside Harbor's task container**. Harbor owns
isolation, timeouts and grading; this adapter does not read verifier assets or
change grading. Offline unit tests are included; no leaderboard result is claimed.

## Prepare on a Linux build host matching the task containers

Requires Python 3.12+, Harbor 0.24.0, Node 22.13+, pnpm 10.12.1 and a Docker-capable
Harbor host. Target containers need glibc, bash and network access for Node setup.
Omega is built from this checkout, not installed from an unpublished npm package.
These setup/live-run commands are not exercised by the offline tests.

```sh
OMEGA_REPO=/absolute/path/to/omega
pnpm --dir "$OMEGA_REPO" install --frozen-lockfile
pnpm --dir "$OMEGA_REPO" build
pnpm --dir "$OMEGA_REPO" --filter @omega/agent-harness deploy --prod --legacy "$OMEGA_REPO/.omega/harbor-agent"
uv tool install 'harbor==0.24.0'
mkdir -p "$OMEGA_REPO/.omega/harbor-runs"
cd "$OMEGA_REPO/.omega/harbor-runs"
PYTHONPATH="$OMEGA_REPO/integrations/harbor" harbor run \
  -d terminal-bench@2.0 --agent omega_agent:OmegaAgent --model openai/gpt-4o-mini \
  --agent-kwarg "omega_dir=$OMEGA_REPO/.omega/harbor-agent" --agent-kwarg profile=full \
  --agent-env "OPENAI_API_KEY=${OPENAI_API_KEY:?set OPENAI_API_KEY}" \
  --agent-env "OPENAI_BASE_URL=${OPENAI_BASE_URL:-https://api.openai.com/v1}"
```

Use another Harbor dataset with `-d`. `openai/<model>` uses Chat Completions and
preserves slashes in the model name; set `OPENAI_BASE_URL` for a compatible server. See
[DeepSeek and GLM route settings](#deepseek-and-glm-route-settings) for how the entry reports defaults for unlisted models.
For Anthropic, use `--model anthropic/<model>` and pass `ANTHROPIC_API_KEY` and
`ANTHROPIC_BASE_URL` instead (the latter defaults to `https://api.anthropic.com`).
Harbor forwards these variables to the container; no relay or remote Omega service
is required. Do not put keys in checked-in files; CLI environment values are visible
to local process inspection, so use a trusted host.

`profile=full` is the default (10,000 turns). `profile=long-horizon-v1` opts into a
100,000-turn backstop without changing its existing completion behavior.
`profile=long-horizon-v2` adds bounded verify-before-finish reminders (at most two
continuations) to v1; use a harness build that ships the selected profile.
None adds a spend cap: configure Harbor's task timeout.
The Node entry accepts a `--profile` name only when the deployed harness's
`resolveProfile` resolves it. A profile decides whether the route window also reaches the context manager; see [DeepSeek and GLM route settings](#deepseek-and-glm-route-settings), and [Teams](#teams) for the society-only flags. An unavailable profile
returns the same generic failure as other setup/argument/provider exceptions.
It reads `--instruction-file` and `--workdir`, writing `--result` as JSON. Harbor
collects `omega-result.json` and `omega-stdout.txt` in agent logs.
`completed` and `budget_exhausted` exit 0 (not a grading pass); `failed` and `canceled`
exit 1. When the profile's verifier ran, the result also has `verificationVerdict`
(`verified`, `refuted` or `unverified`): a `completed` run with `refuted` delivered an
answer its own verifier rejected. The result publishes only that word and omits the verifier's reasons. Generic setup, argument and provider exceptions exit 1; named route switch errors exit 2. No native trajectory is emitted; use [`OmegaHarborAgent`](#native-atif-trajectories) for one.

Typed retryable HTTP responses (429 and retryable 5xx/overloaded) and [pre-send failures proven by Omega’s direct transport](../../docs/public-docs/how-to/models/retry-failed-model-calls.md) share a 600,000 ms cumulative retry-wait budget per model call with full-jitter exponential backoff; `Retry-After` is honored up to 60 seconds per wait without shortening it to fit the remainder. An injected fetch’s connection errno, a reset or a timeout does not prove the POST stayed local. For `anthropic/<model>`, the entry’s model calls use their own connection pool, which closes an idle connection within 2 s whatever `Keep-Alive` timeout the server advertises, so a stale reused connection is not reset before the response headers; a non-default global dispatcher (a proxy agent) is left in charge instead. These calls do not emit the proxy-variables-ignored warning. Each model call may stay silent for 900 s (`LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS`; Core, Omega's model-provider library `@omega/core`, defaults to 300 s) before it is aborted, so a long thinking turn behind a proxy that holds the response headers is not cut. Auth/validation failures and streams with visible output are not replayed; Core library callers keep the three-retry default. Set `OMEGA_MODEL_RETRY=off` in the entry process environment to disable the retry wrapper (also accepts `0`/`false`, case-insensitive and whitespace-trimmed). The headless entry does not accept the code-worker CLI's `--no-model-retry` flag.

## Native ATIF trajectories

`OmegaHarborAgent` (`omega_harbor_agent.py`) is the adapter for runs that need a trajectory,
such as a leaderboard submission. It installs a published `@future-agi/omega` from npm in the task
container, runs `omega chat` there, and leaves an ATIF-v1.8 `trajectory.json` in the agent
logs: messages, reasoning, tool calls with their results, and per-call tokens and cost.
Recognized secrets are redacted before the file is written. No local build is needed.

```sh
OMEGA_REPO=/absolute/path/to/omega
export OPENAI_API_KEY="${OPENAI_API_KEY:?set OPENAI_API_KEY}"
PYTHONPATH="$OMEGA_REPO" uvx --from 'harbor==0.30.0' harbor run -d terminal-bench@2.0 \
  --agent integrations.harbor.omega_harbor_agent:OmegaHarborAgent \
  --model openai/gpt-4o-mini --agent-kwarg version=1.9.0
```

Pin `version` to 1.9.0 or newer: older releases have no `--atif-path`. Without it, the adapter
uses the version in this checkout. The adapter reads the provider key from the environment of
`harbor run`, and also forwards `OMEGA_MODEL_API_KEY`, `OPENROUTER_API_KEY`, `OPENAI_API_KEY`
and `ANTHROPIC_API_KEY` to the container when they are set, so export only the key this run needs.

Harbor's `AgentContext` gets the token totals, cost and per-model usage from the trajectory.
Releases after 1.9.0 leave out a count or price they do not know; 1.9.0 writes it as 0 and
leaves reasoning tokens out of the completion count. The team, attempts, critic
and profile options on this page belong to `OmegaAgent` only.

## DeepSeek and GLM route settings

The entry applies the table below only to an exact, case-sensitive `--model` match. Both rows use the listed window and turn reasoning replay on by default.

| Harbor model | Route window (`limits.contextTokens`; also `windowMax` when the profile has a context manager) | Tool-use protocol |
| --- | ---: | --- |
| `openai/deepseek/deepseek-v4.1-flash` | [1,048,576 tokens](https://openrouter.ai/compare/deepseek/deepseek-v4.1-flash) | [DeepSeek thinking mode](https://api-docs.deepseek.com/guides/thinking_mode#tool-calls) requires reasoning to be returned on subsequent thinking requests with tools. |
| `openai/z-ai/glm-5.3-flash` | [1,048,576 tokens](https://openrouter.ai/compare/z-ai/glm-5.3-flash) | [Z.ai thinking mode](https://docs.z.ai/guides/capabilities/thinking-mode) calls for preserving thinking blocks with tool results. |

**Route window.** Set `--window` on the Node entry or pass `OMEGA_HARBOR_WINDOW` with Harbor's `--agent-env`. Use `on` for the table value, a positive safe integer (decimal digits without leading zeros, from 1 to 9,007,199,254,740,991) for a custom token count, or `off` to skip the table. A table or custom window sets the provider's context limit and replaces `windowMax` if the profile enables a context manager. With the table skipped, the context manager keeps the profile's `windowMax` if set; otherwise the audit shows the window Core resolves from the route, catalog, model family or generic fallback. These numbers are configuration, not backend limits measured by the run. The table comes from the published route lengths; the entry sets no output cap and sends no context-length field.

**Reasoning replay.** Set `--replay-reasoning` on the Node entry or pass `OMEGA_HARBOR_REPLAY_REASONING` (alias `OMEGA_HARBOR_REPLAY_REASONING_CONTENT`) with `--agent-env`. With `on`, Chat Completions sends one reasoning field from each assistant tool-call response back to the same endpoint and model: `reasoning_details` (even an empty array), else non-empty `reasoning`, else non-empty `reasoning_content`. With `off`, it does not keep or resend those fields, except on direct OpenRouter. The switch does not change reasoning effort. The table's vendor docs call for reasoning to be returned with tool calls, so a backend may reject or degrade requests without it.

**Setup failures.** The entry validates route switch values before checking the model prefix or API key. Invalid or conflicting values exit 2; see [exit codes for Harbor route switches](../../docs/public-docs/reference/exit-codes.md#harbor-route-switches).

A missing provider API key or unsupported model prefix stops setup before the audit is built. The entry exits 1 and, if it can write the result file, records `errorClass: "runtime_error:Error"` with no `routeAudit`.

**What the result records.** Once the route is resolved, `omega-result.json` contains `routeAudit`. If the entry writes an arm receipt, it copies the audit to `runReceipt.routeAudit`.

- `model.given` is the supplied model ID and `model.matched` is the exact table ID or `unlisted`. Non-ID text is recorded as `unknown`, except URLs reduced to scheme and host.
- `baseUrl` records only the scheme and host, without credentials, path, query or fragment.
- `window.contextTokens` gives the initial window used by Omega's context manager, or by Core's overflow guard if the profile disables the manager. If neither has an initial window, `contextTokens` is `null` and `configuredContextTokens` shows the requested count or the fallback the manager would use. `window.source` is `table`, `flag`, `env` or `default`. For a default, `window.basis` identifies `profile`, `route`, `catalog`, `family` or `default`; when a switch disables the table window, `window.override` records its `source` (`flag` or `env`) and `value: "off"`.
- `replay.enabled` gives the effective reasoning-replay setting. `replay.source` is `table`, `flag`, `env`, `default` or `provider` (when direct OpenRouter forces replay on). Chat Completions defaults to on except for the exact `openai/deepseek-reasoner` ID. Anthropic's Messages provider keeps its own thinking blocks; the Harbor replay switch does not control it.

See [What a Harbor run used (route audit)](../../docs/public-docs/components/benchmarking-options.md#what-a-harbor-run-used-route-audit) for how to read the audit.

**Warnings.** The entry warns when it ignores valid switches for an unlisted ID, such as a dated slug, a `:nitro` variant or an `anthropic/*` model.

For a replay switch set to `off`, the warning distinguishes forced-on replay (`provider`) from default-on replay for an unlisted direct OpenRouter route (`default`). Direct OpenRouter requires an `openai/` model and the exact base URL `https://openrouter.ai/api/v1`, with one optional trailing slash.

If the profile has no context manager and the requested count is below the overflow guard's 1,024-token minimum, the warning says the switch does not set an initial limit.

The entry lists all applicable reasons on one stderr line. The same line appears in `warnings` in the result, even if stderr is closed. A clean run has `warnings: []`.

**Switch errors.** Use lowercase `on` or `off` without spaces. The window also accepts the positive token counts described above. Values are checked even for unlisted IDs. All values for a setting must agree, including repeated flags and both replay environment variable names. If a flag agrees with the environment, the source is `flag`. For these errors the entry exits 2 before any model call and prints one line without echoing the input. If it can write the result file, the result has `status: "failed"`, the same message without the `omega:` prefix in `errorMessage`, and one of these `errorClass` codes:

| Code | Meaning |
| --- | --- |
| `invalid_harbor_window` | The window value is not `on`, `off` or a valid token count. |
| `conflicting_harbor_window` | Two or more supplied window values disagree. |
| `invalid_harbor_replay` | A replay value is not `on` or `off`. |
| `conflicting_harbor_replay` | Two or more supplied replay values disagree. |

With `--critic on` and a `--critic-model` from the table, that critic model also gets its route settings and reads the switches (see [Independent critic](#independent-critic-single-agent-runs)).

**Comparing arms.** Keep the model ID, endpoint, profile, effort, dataset and other Harbor settings the same. Change only the switch under test, and compare `routeAudit` and `warnings` across results. If the effective windows are equal, there is no window contrast. Direct OpenRouter is not a replay on/off comparison. For an endpoint that honors both settings, inspect a request after the first tool call to confirm that the on arm actually replayed a reasoning field and the off arm omitted it; an empty `reasoning_details` array replayed no reasoning text.

## Effort, usage and MCP

Optionally add `--agent-kwarg effort=high` to the Harbor command. Accepted values
are `low`, `medium`, `high`, `xhigh` and `max`; the adapter rejects other values
before remote setup. The entry accepts the same values via `--effort`, mapping to
`thinkingEffort` for `anthropic/*` and `reasoningEffort` for `openai/*`. Omit effort
(the Python default is `None`) to use the provider default. The chosen
model/API still determines which effort levels it supports.

The entry also takes `--deadline-sec <n>` (a whole number of seconds, 1 or more): the host's timeout for the run.
The run's own deadline sits under it by a margin, the larger of 60 s and 5% of the timeout (rounded up), so the wrap-up and
the write of `omega-result.json` finish before the host stops the process: a 120 s timeout gives a 60 s deadline, 1800 s gives
1710 s and 3600 s gives 3420 s. A timeout the margin would use up gives a 1 s deadline. `--deadline-margin-sec <n>` (a whole
number of seconds, 0 or more) replaces the margin, and 0 removes it. Pass the host's raw timeout as `--deadline-sec`, in whole seconds rounded down: a value that already has a margin taken off gets a second one, so a host that subtracts its own margin passes `--deadline-margin-sec 0`. With a deadline, the run sends one finish message at 90% of
it and ends with the answer it holds once the deadline has passed; `--no-deadline-finish-nudge` turns the finish message off.
`--no-deadline-finish-nudge` or `--deadline-margin-sec` without `--deadline-sec`, or a bad value, writes
`{"status":"failed","errorClass":"usage_error"}` and exits 2 before any model call. An option the entry does not take writes
the same file and exits 1, as any unknown option does.
With a deadline set, `omega-result.json` also holds the integer `deadlineNudgeFired`; without one it holds none of the
deadline counters, and the run uses the profile timing.

The entry also takes `--write-guard` and `--no-write-guard`, which set the profile's `writeGuard` option to `true` or `false` on a copy of the resolved profile; the two together write `{"status":"failed","errorClass":"usage_error"}` and exit 2 before any model call. With neither flag the profile is passed exactly as `resolveProfile` returned it. The harness builds the write guard off by default (opt-in), so `--write-guard` turns the guard on and publishes the counters below; with neither flag or `--no-write-guard` the guard stays off and the result file has the keys it had before the option. In the adapter, `--agent-kwarg write_guard=on` or `write_guard=off` passes the matching flag and leaving it unset passes none. In a YAML job config an unquoted `write_guard: on` or `off` loads as a boolean; `true` and `false` mean the same as `on` and `off`. When the run reports a write guard (a single run, a society or a verified society), `omega-result.json` also holds the integers `writeGuardEvaluations`, `provenanceRefusals`, `confirmRefusals` and `repeatedReadBreaks`; it does not hold the guard's events or any argument value. With `--arm`, the run receipt also holds `writeGuard`: `"on"` when the run reported a write guard, else `"off"`.

For `openai/*` models, thinking-only re-ask and reasoning replay are on by default (replay except for `openai/deepseek-reasoner`). The run deadline applies only with `--deadline-sec`; with it, the run sends at most one finish message (see above) unless `--no-deadline-finish-nudge` is given. No benchmark result is claimed for these defaults.

After Harbor syncs agent logs, `populate_context_post_run(context)` reads exact
values for `usage.inputTokens`, `usage.outputTokens` and `usage.costUsd` into Harbor's
`n_input_tokens`, `n_output_tokens` and `cost_usd`. Missing/null values stay unset;
reported zero values are retained. If Omega marks a figure as a lower bound, the
adapter leaves its Harbor scalar unset and records the figure and qualifier under
`agent_result.metadata.omega.usage`. A pristine snapshot refusal is recorded under
`agent_result.metadata.omega.attempts.pristineChanged`. Cache tokens stay unset because
Omega's harness result does not expose them. Missing or incomplete result files are ignored.

The adapter declares `AgentCapabilities(mcp_servers=True)`. An optional importable
`omega_mcp.harbor_mcp_to_omega(self.mcp_servers)` helper supplies a list of Omega MCP
server configurations or `None`. A list (including an empty list) is uploaded as
`mcp-config.json` beside the instruction and passed as `--mcp-config <path>`; a
missing helper or `None` omits the flag. The helper supports `stdio` and
`streamable-http`; legacy `sse` is not supported by Omega's connector. A helper
validation error raises a clean `ValueError` before the run uploads files or
executes remote commands. The adapter tests stub the helper; mapping tests exercise
it directly. The entry connects that JSON list with `@omega/core.connectOmegaMcpServers`.
Only `connected` and `disabled` statuses allow the task to run; any other status
returns the generic setup failure and exits 1 before creating the harness agent.
On success, its tools are passed as harness `extraTools`. The entry awaits `close()`
in `finally` on success or failure, including failed connection statuses. The capability
declaration does not show that the MCP server is reachable; no live MCP result is
claimed here.

## Single, isolated attempts and swarm

Choose the mode with entry flags or Harbor `--agent-kwarg` settings. These
modes are separate from `--arm S1`, `T` and `T-int`. `SK` is not an arm alias.

| Mode | Entry flags | Adapter kwargs (one per `--agent-kwarg`) |
| --- | --- | --- |
| Single, ordinary workdir | `--attempts 1` or omit | `attempts=1` or omit |
| Isolated copies; select after all finish | `--attempts 3 --attempts-budget-usd 2 --attempts-budget-sec 180` | `attempts=3 attempts_budget_usd=2 attempts_budget_sec=180` |
| Swarm; promote the first verified copy | `--swarm --attempts-budget-usd 2 --attempts-budget-sec 180` | `swarm=true attempts_budget_usd=2 attempts_budget_sec=180` |

The count is 1–8; swarm defaults to 4 and accepts an explicit `--attempts K`.
Both copy modes require a positive USD threshold shared by all attempts and a
wall-clock limit. Once spend reaches the threshold, no new model calls start.
Calls already in flight can bring the final spend above the threshold.
The entry uses `--deadline-sec` minus its margin as the time limit if the
attempt budget in seconds is omitted. An explicit time budget must fit within that
deadline. The adapter takes `deadline_sec` and `deadline_margin_sec` for the same
host timeout and margin. A budgeted single uses the shared spend meter too.
All budgeted modes use Core's list price for the exact provider ID (`openai:<model>`
or `anthropic:<model>`), including swarm review on that route. If Core lists no price
for that ID, the ledger declines the model call before dispatch. The workdir must
accommodate copying to temporary storage outside it; isolation covers the copied
files, not services or absolute paths outside the workdir.

Attempts and swarm do not combine with `--arm`, a society profile or team flags.
Copy modes refuse `--mcp-config` because those servers may operate in the original
workdir. Without a promotion, the isolated selector chooses the result. A budgeted
run adds `attempts` to `omega-result.json`; swarm adds `attempts.swarm` with
per-attempt status, cost, elapsed milliseconds and post count, board totals by kind,
promotion index (`-1` for none) and elapsed milliseconds (`null` for none), count
stopped by promotion and critic check count. Board text and diffs are excluded.

In copy modes (more than one attempt, or swarm), `usage.costUsd` sums settled
spend across attempts. The token meter sits below vendor recovery and retries,
so it counts individual vendor calls from each copy and its reviewer, including
calls before a retry. `usage.inputTokens` and `usage.outputTokens` include usage
from each reply, counting reasoning as output. A failed or cut call without a
reply counts when the spend ledger charges it: the stream started producing output,
or there is no evidence that the request was refused or not dispatched. If the
error reports usage, its tokens are included. If any reply lacks usage counts,
both token counts are omitted. Otherwise, charged calls without usage and calls
still in flight without a reply make the token counts a lower bound:
`usage.tokensLowerBound` is `true` and `usage.callsWithUnknownTokens` gives the
number of calls with unknown tokens. A budgeted single reports its own run's counts.

A budgeted run that reports an attempt event adds `attempts.events`, the counts of
`grader_path_present` (grader paths found), `workdir_touched` (entries written
straight into the real workdir), `apply_skipped` (entries that blocked preflight
or steps skipped during writes, including filesystem errors; count 1 instead
for a whole-apply refusal due to a host abort blocking an unverified copy, the
apply deadline expiring, a workdir identity change, or a verified copy failing
integrity validation), `cost_unsettled` (attempts with a model call in flight when the
cost was read), `critic_size_limit` and `critic_entry_limit` (attempts whose
critic was skipped because the change-set scan hit its size or entry limit; the
swarm row of such an attempt carries `criticDisabled`, `size_limit` or `entry_limit`), and `pristine_changed` (the entries
that differed when the pristine snapshot changed during the run; the run applied and promoted nothing, and the `attempts`
block carries `pristineChanged: true`). A run without such events writes none of these fields. When
`cost_unsettled` is above 0, `attempts.costUnsettled` and `usage.costUsdLowerBound`
are `true`: the calls in flight are not in `usage.costUsd` or the per-attempt costs,
so the receipt reports a lower bound on the spend rather than an exact total.

### Swarm promotion by independent review

Swarm uses `own-check` by default. To review candidates instead, use
`--swarm --swarm-critic review --attempts-budget-usd 2 --attempts-budget-sec 180`
at the Node entry, or add these kwargs to the Harbor command:

```sh
--agent-kwarg swarm=true --agent-kwarg swarm_critic=review \
  --agent-kwarg attempts_budget_usd=2 --agent-kwarg attempts_budget_sec=180
```

Workers and reviewers share the $2 spend threshold and the 180-second deadline;
individual attempts do not get separate budgets. Only a `pass` can promote a candidate. A `fail`, `skipped` or `inconclusive` verdict
does not promote it. If no candidate earns promotion, the isolated selector
chooses the result; that choice does not indicate a passing review.

For each reviewed attempt, `attempts.swarm` reports `criticMode` (execution mode),
`criticTurns` (turn count), `criticTokens` (token count) and `criticMs` (elapsed
milliseconds), not review text. Use `--swarm-critic review` for selection;
`--critic on` is for requesting a revision in a single-agent run.

## Independent critic (single-agent runs)

`--agent-kwarg critic=on --agent-kwarg deadline_sec=900` adds a second harness agent at the first answer. The default is `critic=off`. The critic uses a separate provider instance with the **same vendor and model** as the task agent, at `critic_effort=low`. `critic_model` can select a different model of the same vendor. When the critic's model (`critic_model`, or the agent model when it is not set) is one of the two IDs in [DeepSeek and GLM route settings](#deepseek-and-glm-route-settings), the critic's provider gets that route's `limits.contextTokens` and reasoning replay, and the same switches apply to it; an invalid switch value fails the run before any model call. The critic's profile has no context manager, so it gets no `windowMax`. `critic_budget_sec` defaults to 180, `critic_max_tokens` to 150000, and the critic gets at most 16 turns. The Node flags use hyphens, e.g. `--critic on --deadline-sec 900 --critic-budget-sec 90`. Team arms and society profiles do not take a critic.

The critic receives the task goal and a bounded change summary, not the first answer or agent history. Read `criticReview.executionMode` to distinguish two kinds of evidence:

- `isolated`: the critic can write and run a check or project test in a disposable workspace. The live agent tree is not mounted. The Linux namespace masks `/tests`, `/solution`, `/logs/verifier`, `TEST_DIR` and configured grader paths. When a grader path is present at snapshot time, the prompt withholds the host diff; the critic can still inspect the masked copy. A failure must cite an executed command and an excerpt of its output.
- `readonly-fallback`: isolation was unavailable or the project could not be safely copied. File tools present only changed paths and added lines from a bounded diff (24 KiB); `shell` interprets `pwd`, `ls`, `cat`, `wc -l` and `grep` probes without a subprocess. A grader path present at capture suppresses review in this mode.

The adapter uses `withCriticReview` from `@omega/agent-harness/agent`. Only `fail` requests a revision. `skipped` and `inconclusive` leave the Harbor answer in place; neither is a passing result for a swarm selecting an attempt. See the [critic API and execution limits](../../packages/agent-harness/README.md#independent-critic) before comparing runs across hosts.

Only failures tied to a recorded critic command can request a revision. A malformed verdict, exhausted critic budget or critic error leaves the agent answer in place. The task reserves time for revision before starting the critic. The hard spend ledger also needs a price for a paid provider; an unlisted paid model can stop before its first critic call.

For a base / +critic / +skeptic comparison, keep the agent, task deadline and other settings constant: use `profile=full~no-adversarialVerify` with critic off and on, then `profile=full` with critic off. The no-tool model skeptic is distinct from the probe critic. `usage` includes reported agent and critic usage; an `--arm S1` receipt separates agent `meteredTokens` from `criticMeteredTokens`. `criticReview` contains outcome labels, timing and counts, not findings, commands, paths or evidence. For analysis, report skips by reason and the critic budget-stop rate (budget stops divided by reviews started) alongside outcomes.

### Critic revision budget

`criticRevisions = 1`: the agent can receive one `[TASK-CHECK]` and the repair answer does not trigger a second critic. Each agent run has its own task `maxTurns` cap. With agent cap A and critic cap C, **at most 2A + C ordinary model turns** are available across the task (A + C extra beyond one A-turn agent run). Completion audit can send back once per agent run, including the repair: its two possible turns are *inside* 2A, not on top. Action follow-through is absent from this harness build; a per-run one-send-back variant would also fit inside 2A. Core can separately request tool-free finalization after an agent reaches its turn cap. Provider retries, finalization requests and internal organ calls are not audit or follow-through send-backs. The critic stops before dispatching a finalization request past C.

## Teams

`--agent-kwarg profile=society` runs an Omega team (a flat society: members that each work
in a copy of the task's workdir, joined by an integrating step) instead of one agent. Five
more kwargs set the team up. Each maps to the entry flag of the same name, and each is
refused with any other profile:

| Adapter kwarg | Entry flag | Value | What it sets |
| --- | --- | --- | --- |
| `society_integrator` | `--society-integrator` | `rewrite` or `verifier-only` | The integrating step (`SocietyConfig.integratorMode`). `rewrite` makes one integrating run in the merged workdir. `verifier-only` makes no integrating run: it joins the members' work and runs the harness's required-outputs check, with no model call (see below). Unset, the harness default runs. |
| `society_parts_file` | `--society-parts-file` | a JSON file | The team's parts (`SocietyConfig.parts`), so the planner is skipped and each part is one member run. |
| `society_parts_sha256` | `--society-parts-sha256` | 64 hex digits | The parts file's expected sha256. A file whose bytes differ is refused. |
| `society_width` | `--society-width` | 1 to 32 | How many members work at the same time (`maxConcurrentSubtasks`). With a parts file and no width, the width is the number of parts. With neither, the profile's own width (3) runs. |
| `society_seats` | `--society-seats` | 1 to 20 | How many all-work seats the team has (`SocietyConfig.seats`): ids `harness:member-01` to `harness:member-NN`. With a parts file and no seats, the seats are the number of parts. With neither, the default three members run. |

A parts file of K parts therefore runs K members at once on K seats, `--society-width K --society-seats K`.
Seats mean K deterministic seats, one all-work role each, with no model-bidder calls; the caller's parts
assign the owners. N seats seat N members, and given parts run on those members
by owner, or evenly. A seat's id is `harness:member-` and its number in two digits
(`societySeatId(i)`: `harness:member-01` to `harness:member-20`), which is what a parts
file's `owner` names.

Each member at the same time is a full agent run with its own copy of the workdir, so a wide
team makes that many model calls in parallel and keeps that many copies: size the width to
the provider's rate limits and the container's disk.

On Harbor tasks the integrator runs and stitches the parts; no required output is named, so
`integratorVerified` is false and `integratorChecksRun` is 0. `integratorRan` says whether the
integrating step ran. A path members changed differently still fails the run
(`memberConflict`, `memberConflictPaths`).

```sh
PYTHONPATH="$OMEGA_REPO/integrations/harbor" harbor run \
  -d terminal-bench@2.0 --agent omega_agent:OmegaAgent --model openai/gpt-4o-mini \
  --agent-kwarg "omega_dir=$OMEGA_REPO/.omega/harbor-agent" --agent-kwarg profile=society \
  --agent-kwarg society_parts_file=/absolute/path/parts.json --agent-kwarg society_integrator=verifier-only \
  --agent-env "OPENAI_API_KEY=${OPENAI_API_KEY:?set OPENAI_API_KEY}"
```

The parts file is a UTF-8 JSON object, at most 1 MiB:

```json
{"parts": [{"goal": "Write notes/alpha.txt with the alpha notes"},
           {"goal": "Write notes/beta.txt with the beta notes", "owner": "harness:member-02"}]}
```

It holds `parts` and no other key; a `sha256` key is refused too, since the hash is given
with `society_parts_sha256`. It is checked by the harness's rules for `SocietyConfig.parts`
before any model call: 1 to 20 parts, each an object with a `goal` that is not blank and an
optional `owner`, no two goals the same once case and punctuation are ignored, and each owner
one of the team's seats (`harness:member-01` to `harness:member-NN`). Goals are passed trimmed.

The adapter reads the parts file on the Harbor host when the agent is created and checks its
shape there. It then uploads those bytes beside the instruction and passes their sha256 as
`--society-parts-sha256`, so the entry checks the file it was given. A bad kwarg raises
`ValueError` before the run uploads files or executes remote commands.

The entry refuses a bad value, a parts file it cannot read or that fails a check, a hash
that does not match the file, a hash with no file, a team flag without a profile that runs a
flat society, and seats (a parts file or `--society-seats`) on a harness build that has no
`SocietyConfig.seats`. It writes `{"status":"failed","errorClass":"usage_error"}`, prints one
line, `omega: <reason>`, that holds no path or text from the file, and exits 2 before any
model call.

A team run's `omega-result.json` also holds:

- `societyWidth`: `{"asked": n, "ran": n}`, the width asked and the width the members ran
  at, with `"reason": "sharedWorkdir"` when members ran one at a time in one directory;
- `seatedMembers`: how many distinct members ran the team's member runs, a count;
- `societyIntegrator`: the integrating step. Under `verifier-only` it has the path's
  wiring: `integratorMode`, `integratorRan`, `integratorVerifyCalls`,
  `integratorRewriteCalls`, `integratorVerified`, `integratorChecksRun` (how many required
  outputs the check examined), `memberConflict` and
  `memberConflictPaths` (a count of paths members changed differently). It also has
  `runs`, `tokens` (`input`, `output`, `total`) and `costUsd`, a known 0. Under `rewrite` it
  has `runs`, `tokens`, `costUsd` and `costSource` only. A figure the harness could not
  count is `"unknown"`;
- `societySeats`: the seats the entry gave the team, when it gave any;
- `partsSha256`: the sha256 of the parts file's bytes, when one was given.

These are numbers, booleans and predefined words, with no goal, answer, path or member id. A run
with any other profile writes none of them, and `--profile society` with no team flag writes
the first three.

Offline proof on the Linux rig with Harbor 0.24.0 installed (no provider calls). The team
tests load the built `packages/agent-harness` and `packages/core`, so build the checkout first:

```sh
python3 -I "$OMEGA_REPO/integrations/harbor/test_omega_agent.py" -v
python3 -I "$OMEGA_REPO/integrations/harbor/test_omega_mcp.py" -v
node --test "$OMEGA_REPO"/integrations/harbor/*.test.mjs
```
