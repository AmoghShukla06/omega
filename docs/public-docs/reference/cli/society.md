# omega society
<!-- page: type=reference status=ready -->

Run a society of agents on a goal from the terminal, form one by role bidding to check a roster before a run, and propose task reassignments from fitness records.

`omega society run` uses the runners `omega chat` uses for its society turns.

`form` calls a model only with `--model`, and `optimize` does not call a model.

For the engine behind them, see [Societies](../../orchestration/society.md).

## Synopsis

<!-- verified-by: packages/cli/src/society-command-run.test.ts -->
```text
omega society run --goal <text> [--route <route>] [--model <vendor:model>] [--max-agents <n>] [--max-depth <n>] [--max-seconds <n>] [--token-budget <n>] [--cost-budget-usd <usd>] [--max-output-tokens <n>] [--goal-file <path>] [--member-timeout <n>] [--max-concurrent-subtasks <n>] [--member-copies] [--copies-dir <path>] [--copies-max-files <n>] [--copies-max-mb <n>] [--json]
omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] [--model <vendor:model>] [--json]
omega society optimize --fitness <fitness.json> [--current <allocation.json>] [--json]
```

`omega society --help` and `omega help society` print the family's help, and `omega society run --help` prints the run's: its flags, each route's time limit and the exit codes. `omega society form --help` prints the form's flags and exit codes, and `omega society optimize --help` prints the family's help. Any other subcommand fails with `Unknown society subcommand: <name>` (exit 1). Every subcommand refuses a `--flag` it does not read, with exit 2, and names the flag and the nearest one it reads: `omega society form: unknown option --rolse. Did you mean --roles?`. A flag that takes a value also takes `--flag=value`.

## omega society run

Runs one society on the goal and prints its members with their roles, the result, the token usage, and why the run stopped.

| Route | What runs | Time limit |
| --- | --- | --- |
| `fixed` (default) | `omega chat`'s fixed society turn: one model call proposes 2 to 5 roles for the goal (the standing roles manager, researcher, implementer and critic when the reply holds fewer than 2), the society plans and its members work, and when more than one member answered, one more call merges their answers into one. | 60 s for the whole run |
| `elastic` | `omega chat`'s elastic turn: one call splits the goal into independent parts, one member works on each, and one call joins their answers. The split gives each independent part the goal names (a file, a directory, an area, a listed item) its own member, up to `--max-agents`. Members read and search the workspace with the read-only tools `omega chat` gives its elastic members, and change nothing. | 120 s for the whole run |
| `tree` | The society tree with `omega chat`'s execution verifier: no roles call and no merge call; execution depends on the language, host and opt-in described below. | 180 s for the whole tree, within the tree's step and per-subtask limits |

`--max-seconds <n>` sets the whole run's time limit to `n` seconds on any route. With `--member-copies` the default is 1800 s on both of its routes, because the time a card waits for your answer counts. On `fixed` and `tree`, a call still running when the society tree's result is final is stopped, so the run does not wait for it.

`--token-budget <n>` and `--cost-budget-usd <usd>` set the whole run's budget on every route. Every model call of the run counts: the roles call, the planning, the members and their check-ins, and the merge or join call.

- **Tokens:** a call counts the total it reports (input, output and reasoning), whatever the model's price, so a free model that reports usage is counted too. A call that reports no usage counts about four characters a token on a model that bills. The `echo` model reports no usage at all, so `--token-budget` cannot be measured there: it is refused (exit 2) before any call.
- **Cost:** a call counts the USD it reports, else its price as `omega chat` prices a turn ([Costs in the terminal chat](../../production/cost-and-budgets.md#costs-in-the-terminal-chat)): the list price of the vendor whose route it ran on, not another vendor's, with cached input and reasoning tokens at their own rates. A free model such as `echo` costs 0, so a cost budget on it is honoured but not reached. Where a call has no price (a model the list does not price on that route, a subscription login, the gateway), `--cost-budget-usd` is refused (exit 2) before any call, with the reason.
- **The stop:** once the calls reach a budget, the calls still running are stopped and count nothing more, no call or subtask starts after, and the run exits 3. The call that reaches the budget is counted, so the counted calls can pass the budget by that one call. A call that finishes at the same moment is either counted before the stop or stopped, so the run's `usage` counts the same calls as the stop. The stop's tokens can still be more than `usage`'s input and output tokens: they also count reasoning tokens a model reports apart from its output (Vertex AI's Gemini does) and the estimate for a call that reports no usage.
- **What a provider can bill past the budget:** the budget counts a call when it answers, and nothing reserves budget for a call before it is sent. The calls still running at the stop were already sent: stopping them ends the run's wait, not the provider's work, and providers bill an aborted request's prompt and often what they generated. A run whose calls run at once (`elastic` starts up to `--max-agents` member calls together, at most 32) can therefore be billed past the budget by up to one call for each call in flight at the stop, not one call in all. In a test on `elastic` with 20 members and `--token-budget 5000`, the provider served about 15,450 tokens. Those calls are in neither the stop's amount nor `usage`; the report names them apart as `inFlightAtStop` (`calls`, and `estimatedInputTokens`, a rough estimate of their prompts' size at about four characters a token, not a bound on what a provider charges) and, without `--json`, on an `In flight` line. To keep the bill near the budget, set `--max-agents` low, or set a budget below the spend you can accept by about `--max-agents` calls.
- **The amounts:** the stop prints US dollars from $0.01 up with 2 decimals (`$0.42`), and a smaller amount rounded to 2 significant digits, trailing zeros dropped (`$0.0042`, `$0.00001`), so a real amount does not read `$0.00`.

`--max-output-tokens` caps each call's output.

The `tree` route uses the same execution check described in [Approvals and safety](../../chat/approvals-and-safety.md):

> A team's execution check runs only `node` answers by default, confined to their own folder with no network (not on Linux or Windows with Node older than 25); `bash` and `python` need `OMEGA_SOCIETY_VERIFY_UNCONFINED=1`.

See the existing [opt-in warning and host-specific behavior](../../chat/background-tasks.md#options) before enabling it:

> `1` lets the execution check run `bash` and `python` answers, with no approval, and chat says so at startup (on stderr with `--json`). They inherit only `PATH`, `HOME` and temp variables, and have network.

> `python` runs on macOS only, in its own temp folder: it reads any file you can and writes only there and in temp folders. With `0`, empty or unset, they are not run and the answer stays unverified.

An unverified answer is not an exit-code check. A block that runs and fails makes the node fail, so the run can stop without its result.

<!-- fields -->
| Flag | Default | Description |
| --- | --- | --- |
| `--goal <text>` | required | What the society works on. |
| `--route fixed\|elastic\|tree` | `fixed` | The runner, from the table above. |
| `--model <vendor:model>` | the model `omega chat` uses with no flags | The model for every call of the run, resolved as `omega run --backend <vendor> --model <model>` resolves it: a key stored by `omega login` or the vendor's key variable, or a custom provider by its id. `echo` runs the plumbing with no model. Without `--model`, the run takes the backend and model saved in the current directory's `.omega/chat.config.json` (where `omega setup` saves them) or in `~/.omega/config.json`, as `omega chat` does, and otherwise the one the environment gives. A run whose chat model would be the offline echo fallback is refused (exit 2). |
| `--max-agents <n>` | 5 (`fixed`, `tree`), 8 (`elastic`) | The member limit: any whole number of at least 1, or `unlimited` (also `0`) for none. On `fixed` and `tree`, the member limit the society keeps to when it selects which members survive; a team of the society tree seats up to that many (5 by default), and each team's subtask runs grow with it (16 up to 5 members, then 16 for every 5 more; no per-team limit with `unlimited`, where the budgets and the time limit bound the run). On `elastic`, the most members, one per part of the goal: `--max-concurrent-subtasks` of them work at once and the rest wait their turn, so a run can have thousands. Another value, such as `-1` or `many`, is refused (exit 2) before any model call. |
| `--max-seconds <n>` | 60 (`fixed`), 120 (`elastic`), 180 (`tree`), 1800 with `--member-copies` | The whole run's time limit in seconds, 1 to 3600, on every route. Another value is refused (exit 2) before any model call. A run it stops ends with `terminatedBy` `stopped at the <n> s time limit (--max-seconds)`. |
| `--token-budget <n>` | none | The run's token budget, a whole number of at least 1, on every route. Another value, such as `1.5`, or a model that reports no token usage, such as `echo`, is refused (exit 2) before any model call. A run it stops ends with `terminatedBy` `stopped at the token budget: <used> of <n> tokens used (--token-budget)`. |
| `--cost-budget-usd <usd>` | none | The run's cost budget in US dollars, a plain decimal amount above 0, such as `0.50`, on every route. Another value, such as `1e3`, or a model with no price, is refused (exit 2) before any model call. A run it stops ends with `terminatedBy` `stopped at the cost budget: $<used> of $<usd> used (--cost-budget-usd)`. |
| `--max-output-tokens <n>` | none | The most output tokens any one model call may produce. |
| `--member-copies` | off | Opt-in, on the `fixed` and `tree` routes (`elastic` is refused, exit 2). Each member changes files and runs commands in its own copy under `.omega/society-copies/<run>`. Each write and command asks for approval, as `omega chat` asks. At the end one approval card lists the changes against the directory and any conflicts: approve applies them, deny keeps the staged copy and changes nothing. It needs a terminal to ask at; without one it is refused (exit 2) before any model call. |
| `--max-depth <n>` | 2 | How deep the society tree nests teams on `fixed` and `tree`: any whole number of at least 0 (0 runs one team), or `unlimited`. Refused on `elastic`, and another value is refused, both with exit 2 before any model call. |
| `--max-concurrent-subtasks <n>` | 4 per team; on `elastic` with `--max-agents`, that many up to 32, then min(32, 2 x CPU cores) | The members working at once across the whole run, any whole number of at least 1, on every route (without the flag, `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` or `--max-agents unlimited`, each team runs its own 4 at once, as before): every team of the tree, the teams it seeds and grows, and every society a member starts (such as `delegate_to_society`) take their turns from it, and the others wait theirs, first come, first served. A member that starts a society keeps its turn while that society plans and gives it back while the society's members work. With `--member-copies`, 2 to 32. Another value is refused (exit 2) before any model call. The width and the budgets (`--token-budget`, `--cost-budget-usd`, `--max-seconds`) bound the run, not the member count: a spent budget starts no further member. |
| `--goal-file <path>` | none | Reads the goal from a file, for a goal too long for one argument (Linux takes at most 128 KiB in one). Refused (exit 2) with `--goal`, or when the file cannot be read or is empty. |
| `--member-timeout <n>` | `--max-seconds`, else 60; with `--member-copies` the run's time limit | On `fixed` and `tree`, how long one member may work, in seconds, any whole number of at least 1. A member past it fails with `member execution timed out after <ms>ms`. With `--member-copies`, the wait at the member's card counts. |
| `--copies-dir <path>` | `.omega/society-copies` here, or `society-copies` in Omega's home when this directory cannot be written | With `--member-copies`: where the run's copies are made. A folder inside this directory but outside its `.omega` is refused (exit 2): the copies would copy themselves. |
| `--copies-max-files <n>`, `--copies-max-mb <n>` | 20000 files, 256 MB | With `--member-copies`: the most files and megabytes this directory may hold to be copied, any whole number or `unlimited`. Copies are reflinked (copy-on-write) where the file system can, and copied otherwise. |
| `--json` | off | Print `{ route, goal, model, members, roles, result, deliverable, usage, terminatedBy }`, and `inFlightAtStop` (`calls`, `estimatedInputTokens`) when a budget stopped the run. On `elastic` it adds `plan`: `{ members, maxAgents, why }`, how many members the split started, of how many allowed (`null`: no limit), and the planner's reason. A run that fails before its result (its copies cannot be made, for example) still prints one report, with `deliverable: false` and `error`, and exits 1. |

What it prints:

- **Members:** each member's role, its id and how it ended. A member's role is the label the society tree shows. An `elastic` member is a part of the goal (`member 1/3`), not a role. A member run again keeps one row, with its latest outcome and, in `--json`, `attempts`; on `elastic`, a split made again after a round where every member failed seats the same members, so the list never holds more members than `--max-agents`. Past 50 members the text lists the first 50 and says so; `--json` lists every member.
- **A member that could not do its part:** an `elastic` member that uses no tool and returns an empty result (`[]`, `{}`, `{"findings":[]}`), or, on a goal that names files in the workspace or has a sentence that starts by asking to read, scan, search, open, inspect or audit the repository, the workspace or its files, says plainly that it has no access to the files or no tools, is `failed` with that reason. A finding such as "I cannot see any problems in the code" is not, and on a goal that gives its code inline and only mentions the repository, a member's words are never read this way. A run with any such member is not delivered: `deliverable` is `false`, `terminatedBy` names the parts not covered, the finished work is still printed, and the run exits 1. `fixed` and `tree` do not check for such results. On `elastic`, a provider's content refusal, even sent as an HTTP 500, is not sent again: the run stops with the members' finished work and names the refusal.
- **Roles:** the distinct roles of the members; on `elastic`, each member's part of the goal.
- **Plan** (`elastic`): how many members the split started, of how many `--max-agents` allowed, and the planner's reason.
- **Usage:** the input and output tokens the model reported for the run's calls.
- **Terminated:** `no` when the run delivered its result (`terminatedBy: null`). Otherwise why it stopped: a spent budget's `stopped at the token budget: ...` or `stopped at the cost budget: ...`, `stopped at the <n> s time limit (--max-seconds)` at the run's time limit on any route (`stopped at the 180 s time limit (--max-seconds)` for the tree's default), the tree's termination reason (such as `failed`), the `elastic` route's reason (the parts not covered, for one), or `the assembled answer read as working notes, not a final answer`. A partial result is still printed.

### Member copies

The cards appear on the terminal, on standard error, so standard output can go to a file. They come one at a time, also when several members work at once, and a member's card names the member. Answer `o` to approve once; `d`, Enter or anything else refuses. A card takes an answer once the terminal has been quiet for a tenth of a second after the card appears. What was typed before that answers nothing, and neither does the rest of a line begun before that: the card says so, and you type the answer again. Pasted text never answers a card in a terminal that marks pastes (bracketed paste, which most terminals have). In a terminal that does not, a pasted block of several lines refuses the card, but a pasted single line, or lines that arrive more than a tenth of a second apart, look like typing and can answer it. Ctrl-C stops the run (exit 130).

A member's card shows the change against the file as that member's copy has it. A write you refuse does not reach the directory, and the member's shell cannot make the same write instead. The card at the end lists only what the members' copies hold: approve one member's file, refuse another's, and only the first is on it. It lists paths, not line-by-line diffs: a file that a member's command changed, not its file tools, has its content on no card, so read it in the staged copy the card names. Under the list, the card names each change that cannot be applied, with the reason: a read-only file or folder, a file you changed meanwhile, a file that holds its copy's own path, or a member's change that could not be merged. If the staged copy changes while the card is open, nothing is applied.

The run's time limit closes an open card too, unanswered. At the end card that applies nothing and keeps the staged copy, which the output names. A run whose changes were applied is not stopped by the limit after that.

Standard input and standard error must both be a terminal. In a script or a CI job, where nobody can answer, `--member-copies` is refused (exit 2) and nothing runs.

When you refused some writes and approved others, the status line says how many were refused. A run that applied some files and left others in conflict exits 1, and `terminatedBy` says how many of each.

A run whose members proposed changes and applied none exits 1, with `deliverable: false` and a `terminatedBy` that says why: the writes were refused or failed, or you denied the card at the end. A refused command counts as a proposed change, because a command can write files. A run whose members proposed no change, such as one that only answers a question, exits 0 when it delivers its result, as it does without `--member-copies`.

With `--member-copies` the run ends with a status line after the result:

- `Merged N member copies. No conflicts.` The copies are applied to the directory and `.omega/society-copies/<run>` is removed.
- `Merged N member copies; M files had conflicts, kept at <dir>.` Both versions of each conflicting file are saved in `<dir>`. Open that folder, compare the two versions, and copy the one you want into the directory. Remove `.omega/society-copies/<run>` when you are done.

If you deny the approval card, nothing changes in the directory, the copies stay, and the status line names the staged copy. To run without copies, drop the flag: the members stay read-only.

The card lists each changed path; a symbolic link shows its target and an executable file says so. A path you changed in the directory during the run is not overwritten: the status line names it and the staged copy stays. Each file is replaced only once its new version is written next to it and matches what the card listed, so a full disk or a refused write leaves your file as it was. The status line names each path that was not applied, with the reason. A replaced file is a new file, so a hard link to the old one keeps the old content. Members' file tools refuse any path outside their copy, and the copies hold no git repository, so `git` in a copy stops with "not a git repository".

With `--json`, the report gains `memberCopies`: `{ runId, approved, applied, conflicts, notApplied, kept, status }`. `notApplied` lists the changes that could not be applied or merged, each as `{ path, reason }`.

## omega society form

Loads a roster of candidates (`[{ id, name, capabilities }]`, with `capabilities` as one string) and named roles (`[{ name, description, required? }]`), runs role bidding for the goal, and prints the plan: each role's member, its fit score and rationale, the number of bids and the status.

- **Bids** come from the capability scorer, which compares the words of a role with a candidate's name and capabilities. It calls no model. Its rationale names the candidate's matching words: `Matched writes, reports`. With `--model`, the model bidder bids instead: the capability scorer still decides each role where one candidate is clearly ahead, and the model scores the whole roster for each role it cannot decide, in one call per role.
- **One member per role** while the roster has at least as many candidates as roles: the role with the strongest fit chooses first, and a later role takes its best candidate that is still free.
- **Without `--roles`,** the fixed `researcher`, `implementer` and `critic` roles are used. `--model` changes their bidder, not their source.
- **Status:** `formed`; `blocked`, with the reason, when a required role's bids all fail; or `unformed` when the best fit of the whole plan is 0, so no candidate's words match any role. An unformed plan exits 2; `--json` prints it with `status: "unformed"` and `unformedReason`.

`--model <vendor:model>` is resolved as in `omega society run`. `--json` prints the plan as JSON.

## omega society optimize

Loads agent-task fitness records (`[{ agentId, taskType, successRate, sampleSize }]`) and, with `--current`, the allocation in force (`{ assignments: [{ taskType, agentId }] }`), and prints a proposal: the tasks to move to the agent that does them better, and the agents to retrain or retire. It ignores records with fewer than 3 samples and moves a task only for a gain above 0.05. The proposal carries a `rollbackRef` and is not applied (`applied: false`). `--json` prints it as JSON.

## Exit codes

| Code | When |
| --- | --- |
| `0` | `run` delivered its result, and with `--member-copies` applied a change or had none to apply; `form` formed a society or printed a blocked plan; `optimize` printed a proposal. |
| `1` | An unknown subcommand, a `run` that stopped without its result or, on `elastic`, left a part of the goal uncovered, or a `--member-copies` run that applied none of the changes its members proposed. |
| `2` | A usage error: an unknown flag, a missing or unreadable file, a file that is not the expected JSON, a bad value, no model to run on, a `run` budget the model cannot measure (`--cost-budget-usd` on a model with no price, `--token-budget` on a model that reports no token usage), or `--member-copies` with no terminal to ask at. Also an unformed `form`. |
| `3` | A `run` that its `--token-budget` or `--cost-budget-usd` stopped. Its partial result is printed. |

## Examples

The plumbing, with no model call: the echo model's replies are not an answer, so the tree stops with `the assembled answer read as working notes, not a final answer` and the command exits 1.

<!-- verified-by: packages/cli/src/society-command-run.test.ts -->
```sh
omega society run --goal "Compare token bucket and sliding window rate limiters" --route tree --model echo --json
```

On a real model, name it: `--model google:gemini-3.5-flash` with `GEMINI_API_KEY` set, or a key stored by `omega login google`. The routes, flags, time limits, output and exit codes are tested with scripted models.

`form` and `optimize` on the files of the [Society options example](../../orchestration/society-options.md#the-omega-society-commands):

<!-- verified-by: examples/docs/orchestration/society/society-cli.test.ts -->
```sh
omega society form --goal "Research SQLite writers" --roster roster.json --roles roles.json --json
omega society optimize --fitness fitness.json --current current.json --json
```

<details><summary>Source</summary>

The subcommands, the help and the exit codes: `packages/cli/src/society-command.ts:141-264`, `packages/cli/src/society-command.ts:548-651`; `omega society run --help`, `omega society form --help` and `omega society optimize --help` reaching their own help: `packages/cli/src/cli-subcommand-help.ts:29-41`; the refused flags: `packages/cli/src/society-command.ts:63-135`. `omega society run`: `packages/cli/src/society-run-command.ts:46-145`, `packages/cli/src/society-run-command.ts:239-610`; the time limits, `--max-seconds` and the stop text: `packages/cli/src/society-run-command.ts:68-85`, `packages/cli/src/society-run-command.ts:253-258`, `packages/cli/src/society-run-command.ts:312-345`; the budgets, their refusals and exit 3: `packages/cli/src/society-run-command.ts:259-302`, `packages/cli/src/society-run-command.ts:312-355`, `packages/cli/src/society-run-command.ts:492-509`, `packages/cli/src/society/run-budget.ts:79-126`, `packages/cli/src/society/run-budget.ts:164-303`, each call priced by `omega chat`'s `priceChatTurn` at `packages/cli/src/chat/turn-cost.ts:129-163`, and its US-dollar format at `packages/cli/src/chat/turn-cost.ts:399-409`; the tree's limit of 5: `packages/core/src/society-tree.ts:1157-1172`, `packages/core/src/society-tree.ts:2499-2513`, with `--max-agents` as the carrying capacity at `packages/cli/src/society/run-society.ts:351`; the saved backend and model without `--model`, as `omega chat` reads them: `packages/cli/src/chat/config.ts:798-818`, `packages/cli/src/chat/startup-runtime.ts:439-450`; its runners and the limits they take: `packages/cli/src/society/society-turn.ts:82`, `packages/cli/src/society/society-turn.ts:372-384`, `packages/cli/src/society/elastic-turn.ts:378-380`, `packages/cli/src/society/run-society.ts:182-185`, `packages/cli/src/society/run-society.ts:206`, `packages/cli/src/society/run-society.ts:310-328`, `packages/cli/src/society/run-society.ts:351-354`, `packages/cli/src/society/run-society.ts:475-485`; the tree's whole-tree limit in core: `packages/core/src/society-tree.ts:2484-2498`; the roles call: `packages/cli/src/society/roster.ts:17`, `packages/cli/src/society/roster.ts:179-201`; the execution verifier: `packages/cli/src/society/execution-verifier.ts:315-400`. `omega society form`: `packages/cli/src/society-command.ts:440-542`; the capability scorer and the model bidder: `packages/core/src/society-default-bidder.ts:68-81`, `packages/core/src/society-default-bidder.ts:163-222`; one member per role: `packages/core/src/society-emergence.ts:353-407`. Verified by `packages/cli/src/society-command-run.test.ts`, `packages/cli/src/society-run-max-seconds.test.ts`, `packages/cli/src/society-run-time-limit.test.ts`, `packages/cli/src/society-run-budget.test.ts`, `packages/cli/src/society/run-budget.test.ts`, `packages/cli/src/cli-subcommand-help.test.ts` and `packages/cli/src/society-command.test.ts`.

</details>
