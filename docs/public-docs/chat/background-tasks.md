# Background tasks and task trees
<!-- page: type=core-component status=ready evidence=ci applies-to=chat -->

In `omega chat`, one agent answers by default; teams work when requested. Read [The terminal agent](index.md) first.

<!-- glance -->
- **Surface:** `omega chat`, in line mode and in the full-screen terminal
- **Commands:** `/agents`, `/delegate`, `/background`, `/tasks`, `/task`, `/merge-task`, `/task-tree`, `/route`, `/society`
- **Built from:** the same `@omega/core` engines you import: `createAgentOrchestrationPlan`, `runSocietyTree`, `runElasticSociety` and `createDelegateSocietyTool`
- **Evidence:** keyless CI runs every example; the team example substitutes a scripted model.
- **Run it:** `node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team.ts`
<!-- /glance -->

## When to use

- **A task is big enough to split** across a researcher, coders and a reviewer ([A team works a task inside chat](#a-team-works-a-task-inside-chat)).
- **Keep chatting while work runs** ([Run work in the background](#run-work-in-the-background)).
- **List and run saved workflows** ([`/workflows`](#find-and-run-a-saved-workflow)).
- **Approve or reject a waiting workflow** ([Decide from `/tasks`](#decide-a-saved-workflow-approval-from-tasks)).
- **Coders must not clash** ([Coder lanes get their own git worktree](#coder-lanes-get-their-own-git-worktree)).
- **A prompt on a schedule** ([Schedule a prompt](#schedule-a-prompt)).

<details><summary>Source</summary>

The live test runs the team session on Gemini 3.5 Flash through Vertex AI in a scratch workspace: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/chat/ch2/chat.live.test.ts`. CI does not run it. It fails unless the model wrote the plan (a failed planner call is replaced by a fallback tree that says so) and lane `bg-1` did not fail. Recorded: the planner wrote three nodes on one run (`research-project`, `create-contributing-md`, `verify-and-integrate`) and four on another (`inspect-project`, `create-contributing-md`, `verify-and-review`, `finalize-contribution-guide`). Both times it started the researcher as `bg-1`, and the script stopped after `/tasks` with the coder waiting.

</details>

## When not to use

- **A small change.** One agent is faster ([The terminal agent](index.md)).
- **Teams in your own code** ([Run parallel coding lanes](../how-to/multi-agent/run-parallel-coding-lanes.md), [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md)).

## Smallest working example

The session lists read-only `researcher` and all-tool `coder`, delegates foreground research, then starts background work:

<!-- include: examples/docs/chat/ch2/delegate.session -->
```text
/agents
/delegate researcher list the files in this project
/background researcher summarize README.md
/tasks
```

<!-- verified-by: examples/docs/chat/ch2/delegate.test.ts -->
```bash
omega chat --backend echo --json < examples/docs/chat/ch2/delegate.session
```

Each command prints one JSON receipt. A script beside the session file prints the fields:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/delegate.ts -->
```text
/agents: researcher (read-only), coder (all)
/delegate researcher: success, scope read-only, result "Echo: list the files in this project"
/background researcher: started bg-1, scope read-only, artifact only true
/tasks: bg-1 researcher done
```

`/delegate` returns the sub-agent’s answer without a main-agent turn. `/background` returns a lane ID immediately. The offline `echo` backend repeats the task; a model can read and cite files.

`/agent researcher` asks the main agent to stay within the researcher’s scope; it keeps its own tools. `/agent main` clears the preference.

<details><summary>Source</summary>

The two sub-agents and their instructions are `CHAT_SUBAGENTS` (`packages/cli/src/chat/subagents.ts:50-68`); a read-only sub-agent keeps only the tools annotated read-only whose claim counts (`packages/cli/src/chat/subagents.ts:99-101`; [Read-only tool sets](approvals-and-safety.md#read-only-tool-sets)). The default single-agent answer is `resolveDefaultSocietyRouting` (`packages/cli/src/chat/tui/live-controller.ts:1697-1722`). `/agent` only sets the preference (`packages/cli/src/chat/agent-control-surface.ts:33-81`), which becomes a line in front of each message (`packages/cli/src/chat/operator-state.ts:335-337`).

</details>

## Run work in the background

| Command | What it does |
| --- | --- |
| `/background [researcher\|coder] <task>` | Start a lane (default: read-only researcher). `@name` requires that agent; an unknown one is refused (`unknown_agent:<name>`). |
| `/tasks`, `/task <id>` | List statuses, attempts, tool counts and results; inspect a lane's artifact and worktree or a saved workflow's steps and run ID. |
| `/merge-task <id>` | Merge a lane's artifact through a governed turn. See [Dependent lanes](#dependent-lanes) for the `outside` and `continue` lines from a repository subfolder. |
| `/resume-task <id>` | Resume a stalled lane. This command refuses script lanes with `script_lane`; [resume the orchestration run](orchestration-script-run-checks.md#resume-a-failed-or-paused-orchestration-script) instead. |
| `/cancel-task <id>` | Stop one lane. To stop the orchestration run and its active lanes, use [`/scripts cancel <runId>`](orchestration-script-runs.md#cancel-a-run). |
| `/continue-task <id> <message>` | Send a follow-up to the same agent in the same lane, not a [handoff](../orchestration/handoffs-and-teams.md); a script lane is refused with `script_lane` ([Lanes](orchestration-script-runs.md#lanes)). See [Continue a background lane](#continue-a-background-lane) for eligible lanes and receipts. |
| `/workflows` | List saved workflows and their last run, or print the guide with `/workflows help`. See [Find and run a saved workflow](#find-and-run-a-saved-workflow). |
| `/<name> [input]` | Start a saved workflow in the background. Input is text or a JSON object or array. |
| `/workflow-approve <task-id>` | [Decide a waiting approval](#decide-a-saved-workflow-approval-from-tasks). |
| `/ps` | Show the foreground turn and every lane. |

In the full-screen chat, running lanes also show in a tray above the status line, oldest first, with how long each has run: `◦ task  research the auth flow · 1m 04s`. The tray also lists the chat's own shell commands, MCP servers that are still connecting, and loading a session or connecting an MCP server once it takes more than a moment. A lane that stops stays a few seconds as `✓ done after 1m 12s`, `✗ failed after 8s` or `↻ stopped, resumable`. The footer says how many are running and how to stop one: `/ps` opens the process panel, where ↑ ↓ pick a row and `k` stops it. With nothing running in the background the tray takes no room.

### Foreground and lane contract

A background lane starts from its own context and policy snapshot and keeps its own transcript. `/config background-verify=on` (default off) turns on lane verification before launch.

| Concern | Foreground chat | Background lane |
| --- | --- | --- |
| Trust | Uses the current workspace trust decision. | The same decision; it cannot widen it or inherit later foreground grants. |
| Approvals | Foreground approval channel and its session grants. | A lane-scoped approval origin; foreground grants and saved command rules are not inherited. |
| Sandbox | Foreground tools use the session sandbox. | A coder lane gets its own worktree and sandbox; an artifact-only lane stays proposal-only. |
| Tool scope | The foreground tool surface. | The sub-agent's strict allowlist; foreground orchestration and merge controls are withheld. |
| Cancel | Stops the active foreground turn. | `/cancel-task` aborts that lane and records its terminal state; an exit can leave it resumable as `stale`. |
| Cache and context | The next foreground turn uses the current conversation context. | Its own transcript and context snapshot; later foreground history does not change a running lane. |
| Verification | The foreground verifier follows the chat's normal policy. | `/config background-verify=on|off` at launch, for artifact-only lanes; a coder lane has no completion check, so its receipt says off. `/tasks` and `/task <id>` print `verification=on|off`. |

It applies to lanes launched or continued afterwards.

### Find and run a saved workflow

Run `/workflows` in `omega chat`:

<!-- verified-by: packages/cli/src/chat/slash-command-runtime-saved-workflows.test.ts -->
```text
  Saved workflows:
    /fixture-flow · workflow: Fixture fixture-flow (workspace)
      run       /fixture-flow [input]
      last run  bg-4 waiting for approval: release-approval (step approve) — /workflow-approve bg-4
  Save, run or fix a saved workflow: /workflows help
```

The latest start must match command, file and scope. For `no run in this session`, use the `run` row. `bg-4 cancelled` or `bg-4 stale — stored run waiting for approval: release-approval (step approve)` is not a live wait. For `bg-4 failed at build`, inspect `/task bg-4`, fix the cause and rerun. Restart chat after editing the file.

With no saved workflow, the list prints `No saved workflows.` and where to save one, in the format `omega workflow run` accepts. For missing workflows, see [names and directory trust](#lane-tools-and-permissions).

### Save and fix a workflow

In text-mode chat, `/workflows help` prints:

<!-- verified-by: packages/cli/src/chat/workflow-guide-surface.test.ts -->
```text
  Saved workflows: save, run and fix
  Save     .omega/workflows/<name>.workflow.json in this project, or
           $OMEGA_HOME/workflows/<name>.workflow.json (default ~/.omega),
           as the JSON that `omega workflow run` accepts; /exit and start
           omega chat again to register /<name>
  Run      /<name> [input] prints "Started background workflow bg-1: ..."
  Follow   /task bg-1 shows steps and errors; /tasks lists every task
  Approve  /workflow-approve bg-1 [--reject --reason <why>] decides one wait;
           with several waits, /task bg-1 lists them: add --approval <id>
  Failed   /workflows shows "bg-1 failed" (plus "at <step>" when known);
           /task bg-1 shows the error
  Refused  "Workflow not started: /<name> (<reason>)"; most add a fix hint
  Fix      omega workflow validate <file> checks the JSON; then /exit, start
           omega chat again and run /<name> [input]
  Missing  omega chat --no-tui prints startup skip notes; with no note,
           check the directory and the .workflow.json suffix
  Setup guides: /recipe list; full receipt (JSON): /workflows --json
  https://docs.futureagi.com/docs/omega/chat/background-tasks#save-and-fix-a-workflow
```

| Row | What it means and what to do if it fails |
| --- | --- |
| `Save` | A non-default `OMEGA_PROFILE` adds `profiles/<slug>` to the Omega home. The file name is the command; see [names and directory trust](#lane-tools-and-permissions). |
| `Run`, `Follow` | Input is text or a JSON object or array. The task ID is in the `Started` line. |
| `Approve` | A decision takes effect at once. See [Decide a saved workflow approval](#decide-a-saved-workflow-approval-from-tasks). |
| `Failed` | `/task <id>` shows step rows and the `error` row. Fix the cause, restart chat if you edited the file, and run `/<name>` again. |
| `Refused` | No task starts. Most reasons end with a hint, such as `use omega workflow run`. |
| `Fix` | Checks the JSON without running steps, not directory trust or chat refusals. |
| `Missing` | Line-mode startup prints `workflows: skipped <file> (<scope>): <detail>`, or a count when the directory runs reduced: type `/trust` at a terminal, then restart chat; see [directory trust](sandbox-and-safety-trust.md#directory-trust). A file without the `.workflow.json` suffix gets no note. |

`/recipe list` prints the setup guides as text. `/workflows --json` and `/workflows help --json` print the full receipt, with the `/diff` review loop and command categories. `Command not run: /workflows only accepts --json and help.` means use bare `help`, not `--help`.

### Decide a saved workflow approval from /tasks

Read the notice or `/tasks`, then inspect the task ID and decide:

| What to run | What you see and what to do |
| --- | --- |
| `/tasks`, then `/task bg-4` | The notice says `bg-4 /fixture-flow is waiting for approval release-approval (step approve) — /workflow-approve bg-4 [--reject --reason <why>]`. `/tasks` shows `workflow: waiting for approval: release-approval (step approve)`; `/task bg-4` lists `approval release-approval (step approve)` and any reason. The suffix appears only for distinct IDs. |
| `/workflow-approve bg-4` or `/workflow-approve bg-4 --reject --reason Needs review` | Approval prints `Approved release-approval: decision accepted; bg-4 is resuming. Follow it with /task bg-4.` If you see `bg-4 is not waiting for approval approve; it waits for release-approval (step approve).`, retry with `/workflow-approve bg-4 --approval release-approval`. Use the ID before the parentheses. For multiple approvals, `/task bg-4` lists the IDs and `--approval <id>` is required. |
| `/task bg-4` if cancelled or stale | Use its `omega workflow approve` line with the printed run ID and `--run-store` path. |
| `/workflow-approve bg-4 --json` for refusal codes | `not_waiting` means the task has no pending approval. A failed scan, `workflow_changed`, or `workflow_file_changed` records no decision: chat compares the stored and saved definitions before claiming a run. Formatting and key order do not count. Restart `omega chat` and relaunch to use an edited file. |

| To check | What to run and what you see |
| --- | --- |
| Delivered follow-ups | `/task <id>` shows attempts and a count such as `1 steer`, not the message. A missing `task.executionReceipt.attempts[].steersDelivered` in `/task <id> --json` does not confirm delivery. |
| A denied tool | `bg-1 /cleanup: step clean done (1 attempt) (2/3 steps) · 1 tool denied: terminal_exec (approval) · /task bg-1 for details`. In `/task bg-1 --json`, `task.workflowRun.executionReceipt.tools` gives refusal codes, not arguments or outputs. |
| A workflow result | `/tasks` prints the result and `artifact: none (workflow lane; output above)`. Inspect steps and the stored run ID with `/task <id>`; there is nothing to merge. |

### Lane tools and permissions

Lanes use a strict tool allowlist. `/config background-verify=on` (or `OMEGA_BACKGROUND_LANE_VERIFY=1` when headless) opts into the [completion-claim check](index.md#answer-display-and-check-calls) if a verifier is available; objections can trigger repair and recheck calls.

| Lane rule | Detail |
| --- | --- |
| First model call | Ordinary background agent lanes take turns on the first model call, then run concurrently. |
| Transcript | Each lane keeps its own: its prompt, its assistant turns, its tool calls with their arguments, its tool results and the follow-ups folded into it, without the parent chat history it started with. At most 160 messages and 64,000 characters; a tool result over 4,000 characters, or another message over 8,000, is clipped and marked, and the oldest whole tool-call groups are dropped first, so no tool result loses its call. The same caps apply again when a stored transcript loads. |
| Where it is stored | On the task record in the session, as the chat history is, so a restarted chat continues a lane from it. It holds tool output, which can include text read from files. `/tasks --json` reports the message count, not the text. A lane recorded before transcripts existed continues from its task and its result. |
| Pending follow-ups | A follow-up waiting for a running lane's next tool result is held in memory and is lost when the chat exits. Cancelling the lane drops it. The exit prints it as `↪ bg-1 was still running when the session ended — not delivered — /continue-task bg-1 <message>`, the command that sends it again in the next session. |
| Piped input ends | When a piped session (`omega chat --no-tui < steps.txt`) reads its last line while a lane runs, it prints `input ended while bg-1 is running — waiting up to 60 s for it to settle (Ctrl-C stops waiting)`. The lane finishes, a pending follow-up reaches its next tool result, and the session prints `lanes after input ended: bg-1 done` before it exits. A lane still running after 60 s is detached and restores as `stale` in the next session. |
| Tools withheld from lanes | Worktree lanes, artifact-only lanes and saved-workflow agent steps cannot call `start_background_task`, `continue_background_task`, task-tree execution and retry tools (including `advance_task_tree`), `request_background_merge`, `schedule_task`, `delegate_to_society`, `forge_tool` or `improve_tool`. Foreground chat and operator commands still control that work. Planning and inspection can be offered. A prompt that a lane's settle event starts, such as a scheduled `on-event background:done` prompt, runs as your own turn. |
| Lane tool refusal | If the runtime allowlist refuses a withheld lane tool, the tool does not run. Text views show the name and code, for example `schedule_task (inside_background_lane)`. In JSON, look for `reason: "inside_background_lane"` in the lane’s `executionReceipt.tools`, or in `workflowRun.executionReceipt.tools` for a saved workflow. Continued lanes keep prior recorded refusals in the receipt’s `attempts[].tools`. The `continue_background_task`, `schedule_task`, and `delegate_to_society` handlers also refuse lane calls with `inside_background_lane`. |
| Follow-up arguments | If the task ID or message is missing, `/continue-task --json` reports `commandError.reason: "missing-arguments"`. `missing_message` is an empty-message refusal from the tool or runtime, not a slash-command argument error. |
| Follow-up refusals | `not_found`, `missing_message`, `worktree_released` (a coder lane whose worktree was released; start a new one with `/background coder <task>`), `task_tree_lane` (task-tree lanes keep their own retry rules), `workflow_lane` (use `/workflow-approve`), `cancelled` (a cancelled lane; start a new one), `unknown_agent`, `model_not_admitted` (managed settings or the org policy block the agent's own model), `tool_budget_exhausted` and `background_runtime_shutdown`. |
| Saved workflow names | A lower-case letter followed by up to 47 lower-case letters, digits or hyphens; a file over 512 KiB is skipped, by its size before it is read, and a symlink (`symlink`) or anything that is not a regular file, such as a FIFO (`not_regular_file`), is skipped without being read. A workspace file wins over a user file of the same name. A name that a built-in command, an alias, an extension, a palette entry or a full-screen command claims is skipped with a note, and a skill of the same name loses to the workflow. |
| Saved workflow trust | Workspace files need directory trust at load and launch; `--trust-directory reduced` admits none. The Omega home `workflows` folder loads either way. |
| Saved workflow isolation | Workflows run in your checkout under chat's gate, not in a worktree. Runs use `.omega/workflow-runs.json`. |
| Saved workflow refusals | At any depth: `unknown_agent:<id>` for another agent or an inline `config.agent` spec (`unknown_agent:inline` without an ID); `tool_step:<id>` for a tool step. Replace it with an agent step using chat's approval gate. Scans over 1,024 levels or 262,144 objects and arrays refuse with `workflow_scan_limit:depth` or `workflow_scan_limit:nodes`. |
| Lane approvals at the chat's gate | Artifact-only and saved-workflow lanes share the chat runtime, but their session grants apply only to that lane run. They do not read or write the foreground session grants or saved command rules. The lane run input omits the foreground's approved command prefixes. A later foreground edit approval cannot switch a running lane into `auto-edit` in either line mode or the full-screen interface. Both the full-screen overlay and the shared line-mode prompt identify the lane separately from the action, for example `background lane bg-1 · workflow`. The overlay opens on deny and shows one approval card at a time, queuing other requests; line mode denies a blank or unrecognized answer. Neither offers or accepts a saved-rule choice. Without an approval channel, an action that needs confirmation is denied. |
| Worktree approvals | A worktree lane also does not inherit the foreground chat's session grants or saved command rules. Worktree lane cards do not offer project rules. A line reader on its own cannot ask for tool approval in a worktree lane. A foreground edit choice cannot switch a running worktree lane into `auto-edit`. The mode must be active when the lane starts, continues, or resumes. |
| Consequential browser confirmations | A shared-runtime lane uses its approval channel. A worktree lane uses the foreground browser confirmation path, including its line prompt if available. Both name the lane separately from the page origin shown in the action. |

### Forge controls in lanes

| What to check | What you see and what to do |
| --- | --- |
| A background lane or a saved-workflow agent step | At start and resume, `forge_tool` and `improve_tool` are withheld. Registering either after launch does not let the lane call it. Run `/task bg-1` with your lane ID after a denial; look for `forge_tool (inside_background_lane)` or `improve_tool (inside_background_lane)`. `/task bg-1 --json` reports `reason: "inside_background_lane"` in the recorded tool entry. |
| A call that reaches the forge handler | The error is `forge_tool is refused inside a background lane: it can change the shared tool registry.` or `improve_tool is refused inside a background lane: it can change the shared tool registry.` Instead of retrying the lane, run `omega chat --forge-tools`, check `/forge`, and request creation or repair in foreground chat. |

<details><summary>Source</summary>

The follow-up command is in `packages/cli/src/chat/background-lane-surface.ts`, its tool in `packages/cli/src/chat/background-continue-tool.ts`, the transcript in `packages/cli/src/chat/lane-transcript.ts`, and the steer framing `frameLaneSteer` in `packages/cli/src/chat/steer-delivery.ts`. Saved workflows load in `packages/cli/src/chat/saved-workflows.ts` and run in `packages/cli/src/chat/saved-workflow-lane.ts`; the per-step view is `packages/cli/src/chat/workflow-lane-progress.ts`. The loader stats a workflow file before it reads it at `packages/cli/src/chat/saved-workflows.ts:147-151`. The start check is `savedWorkflowStartRefusal` (`packages/cli/src/chat/saved-workflow-lane.ts:142-154`), and the walk it reads, with its depth and object budgets, is `scanSavedWorkflow` (`packages/cli/src/chat/saved-workflow-lane.ts:198-227`). A stored transcript is capped again at `packages/cli/src/chat/lane-transcript.ts:225-244`. The tools a lane is not offered are at `packages/cli/src/chat/tool-surface.ts:113-136`, the refusal inside a lane at `packages/cli/src/chat/background-continue-tool.ts:49-56`, and the settle hook runs outside the lane at `packages/cli/src/chat/background-runtime.ts:586-592`. A lane's approval at the chat's gate takes its origin at `packages/cli/src/chat/approval-gate.ts:2254-2256`, from `packages/cli/src/chat/lane-approval-origin.ts:23-63`.

The lane commands are `CHAT_TEAM_COMMAND_REFERENCE` (`packages/cli/src/chat/subagents.ts:70-85`). The verifier opt-in and the allowlist are `packages/cli/src/chat/background-runtime.ts:979-980` and `packages/cli/src/chat/background-runtime.ts:1228-1230`. The session's turn is `createBackgroundLaneGate` (`packages/cli/src/chat/background-lane-gate.ts:38-94`), taken around each lane attempt at `packages/cli/src/chat/background-runtime.ts:1203`.

</details>

### Continue a background lane

| Lane state | Command, receipt and next step |
| --- | --- |
| Served run | `omega serve` records no steer, so Studio shows no receipt. `/continue-task` is for terminal `omega chat`; use the eligible lane rows below to send a follow-up and check its receipt. |
| Running ordinary background agent lane | For saved-workflow and task-tree lanes, see **Refused** below. Enter `/continue-task bg-1 Summarize the risks` for an agent lane. A `↪ steering background lane bg-1` receipt acknowledges the queued text. Delivery at the next tool result prints `↪ steer delivered to background lane bg-1 at a tool boundary — folded into the lane's context`. If the lane finishes or fails first, the `not delivered` notice prints the command to resend. If you cancel the lane, the queued text is dropped without that notice; start a new lane with `/background researcher Summarize the risks` (or use the original lane's agent). |
| Eligible settled lane | First run `/tasks` and check that the lane is `done`, `failed` or `stale`. For a finished researcher lane `bg-1` on its first attempt, `/continue-task bg-1 Summarize the risks --json` returns `{"continueTask":{"protocol":"omega-chat-background-lane/v0","ok":true,"id":"bg-1","mode":"continued","status":"running","attempt":2}}`. This adds an attempt with that lane's transcript and recorded worktree, if it has one; it does not prepare another worktree. Inspect it with `/task bg-1`. If the receipt says `ok: false`, use the refusal reason to pick the next action below. |
| Refused | For a cancelled lane, `/continue-task bg-1 Summarize the risks` prints `Not continued: bg-1 — cancelled (cancelled, status cancelled).` and `Next: /task bg-1`. Inspect it with `/task bg-1`, or start fresh with `/background researcher Summarize the risks` (or use the original lane's agent). For `worktree_released`, start a new coder lane with `/background coder <task>`; for `task_tree_lane`, use `/task-tree`; for `workflow_lane` waiting on approval, use `/workflow-approve <id>`. See the [lane rules](#run-work-in-the-background) for other refusals. |
| Follow-up from the main agent | The main chat agent can use the high-risk `continue_background_task` tool. The lane reads those follow-ups as coming from the chat agent, not from you. |

<details><summary>Source</summary>

The receipt is formatted in `packages/cli/src/chat/background-lane-surface.ts:318-355`. The runtime checks whether a lane can continue in `packages/cli/src/chat/background-runtime.ts:1757-1800` and records a new attempt in `packages/cli/src/chat/background-runtime.ts:1813-1829`. The undelivered notice and cancellation exception are in `packages/cli/src/chat/background-runtime.ts:1172-1184`, and the delivery confirmation is in `packages/cli/src/chat/steer-delivery.ts:313-319`.

</details>

## Coder lanes get their own git worktree

In git, coder lanes write in temporary worktrees on `omega/chat/<session>/<task>-<uuid>` branches, starting from `HEAD` without uncommitted changes. Task-tree lanes can instead start from [dependencies' work](#dependent-lanes), including uncommitted files. The lanes do not change your working tree unless you merge; finished coder nodes require merge review to settle.

`/merge-task <id>` runs one governed turn in your main session. The agent reads the lane's artifact, inspects the workspace, and applies the change with the normal tools, so the approval gate and the sandbox decide what lands. The turn ends by answering your original request, not with the merge status alone.

`/merge-task all` does the same for every finished coder lane that applies cleanly. After either merge, chat removes a lane's checkout and branch only when your workspace holds all of that lane's changes, compared by content. Otherwise both stay, and chat prints `kept <id>` with the `/merge-task <id>` to run next.

When only some of a lane's files were applied, its receipt says `applied in part` and names the files left. That lane is not merged: nodes that depend on it wait until `/merge-task <id>` applies the rest. A file you both changed counts once a merge turn edits it.

Chat releases a coder lane’s clean worktree when it completes, if Git permits the removal. The artifact can still show status and a diff summary.

| Command | What you see and what to do |
| --- | --- |
| `/task <id>` | `worktree: released` confirms the checkout is gone. If removal failed, the task shows its path. The sweep also removes unprotected worktrees older than 24 hours (`OMEGA_WORKTREE_SWEEP_MAX_AGE_H` changes the age). |
| `/continue-task <id> <message>` | If chat reports `worktree_released`, start a fresh lane with `/background coder <task>`. From a follow-up sent by the chat agent, the tool result reads `not delivered: bg-1 worktree was released (worktree_released). Next: /background coder <task>` (with your lane ID). |

<details><summary>Source</summary>

The branch and the path are `packages/cli/src/chat/background-worktrees.ts:58-66`. The worktree is added at `packages/cli/src/chat/background-worktrees.ts:72` from `HEAD`, or from the base commit a task-tree lane passes (`packages/cli/src/chat/background-worktrees.ts:56`). Merge review is `packages/cli/src/chat/background-merge-review.ts:13-33`. The merge turn's instructions are `buildMergeBackgroundArtifactPrompt` (`packages/cli/src/chat/background-tasks.ts:1088-1105`); from a subfolder workspace `/merge-task` adds `backgroundMergeWorkspaceNote` (`packages/cli/src/chat/background-worktree-base.ts:475-498`) and prints its `outside` and `continue` lines (`packages/cli/src/chat/background-lane-surface.ts:187-200`). The sweep is `packages/cli/src/chat/worktree-sweep.ts:6-24`.

</details>

## Plan a task tree

`/task-tree run <task>` asks a planner for a dependency tree (at most 8 nodes, acyclic). Each node has an id, title, objective, role, lane, dependencies, success criteria and expected evidence.

- Roles: `researcher`, `coder`, `reviewer`, `integrator`, `memory_steward`, `critic` and `owner`.
- Lanes: `researcher` and `coder` run in the background; `society` runs a team (elastic by default); `direct` decides without tools from dependencies' evidence.
- A missing or unknown lane defaults from its role: `researcher` -> `researcher`, `coder` or `reviewer` -> `coder`, other roles -> `society`.
- A dependency-free `direct` researcher, coder or reviewer moves to a tool lane; a `reviewer`, or a `critic` on `coder`, runs read-only as `researcher`.

For an [Omega request](#choose-how-turns-run), chat adds missing review, outside-research or synthesis nodes. "Review safety and evidence" runs read-only and checks safety gates, test evidence and unsupported claims (or, across worktrees, outputs and merge state).

The run dispatches the first ready wave, waits `--wait-ms`, then drives up to `--max-steps`, starting at most `--max-launches` unblocked lanes per step ([Options](#options)). It stops on completion, pending coder review, running lanes, blockage, failure or budget exhaustion. Only finished trees end `done`; others report `not done` with next steps.

`/task-tree drive` (or `continue`) resumes the latest tree without re-planning; it takes `run`'s flags, plus `--receipt-id <id>` for an earlier tree. `/task-tree` shows the latest state, or one tree with `--receipt-id <id>`.

A run does not re-plan, auto-merge or claim verification (`verified: false`). Every node records its lane and receipt, and coder edits wait for your merge.

<details><summary>Source</summary>

The plan schema is `packages/cli/src/chat/task-tree-tool.ts:30-56`, the node limit `packages/cli/src/chat/task-tree-tool.ts:87`, and the planner's reply is checked for ids, dependencies and cycles at `packages/cli/src/chat/task-tree-tool.ts:184-251`. The lanes are `packages/cli/src/chat/task-tree-plan-lanes.ts:10-64`: `laneForRole` picks a lane from the role, and `withExecutableDirectLanes` moves a dependency-free `direct` node, applied to every plan at `packages/cli/src/chat/task-tree-tool.ts:403-415`. The run's description and bounds are `packages/cli/src/chat/task-tree-run/tool.ts:21-78`, and the stop reasons `packages/cli/src/chat/task-tree-drive/types.ts:17-25`. The slash command's arguments are parsed at `packages/cli/src/chat/task-tree-surface/input.ts:55-298`: `drive` and `continue`, `--receipt-id` and the flags. Missing nodes are added to a draft tree about Omega only (`packages/cli/src/chat/task-tree-plan-fallback.ts:72-74`) at `packages/cli/src/chat/task-tree-plan-fallback.ts:167-300`. `/task-tree run` passes the request to the task-tree tool (`packages/cli/src/chat/slash-command-composition.ts:2153-2178`); the review node, its lane and its two objectives are `packages/cli/src/chat/task-tree-review.ts:30-95`. The plan becomes a `createAgentOrchestrationPlan` from `@omega/core` (`packages/cli/src/chat/task-tree-tool.ts:1-3`).

</details>

### Drive until done

| `--until-done` ends | Cause | `continue` names |
| --- | --- | --- |
| `done` | every node is done; meanwhile it drove on as lanes settled, printing each node state change | |
| time budget | `--budget-ms` ran out: no new step starts after it, and a step already running finishes first | `/task-tree drive --until-done` |
| step budget | `--max-steps` steps ran; the plan and its first wave are step 1 | `/task-tree drive --until-done` |
| merge review | nothing else can run; the rest waits for `/merge-task` | each `/merge-task <id>`, then `/task-tree drive --until-done` |
| blocked | a lane failed, went stale or was cancelled, so the nodes after it cannot start | for a failed or stale lane, `/task <id>` and `/resume-task <id>`; for a cancelled one, `/task-tree --json`; then `/task-tree drive --until-done` |
| a step failed, or no node changed | the failure text follows on a `why` line | `/task-tree drive --until-done`; after `dependency_base_conflict` or `dependency_worktree_missing`, each `/merge-task <id>` it names first; after `dependency_new_files_missing`, the `/code <objective>` of each lane it names first, in a chat at the repository root for a lane with a file outside a subfolder workspace ([Dependent lanes](#dependent-lanes)) |
| stopped | you stopped the command (Esc in the full-screen terminal); its lanes keep running | `/task-tree drive --until-done` |
| the run saved no tree | the planner chose a single path, the run failed, or you stopped it before it saved its tree (the bounded run ends `not done  this run saved no tree`) | `/tasks` when you stopped it after its lanes started, still running or settled (running the task again would start them twice or redo them); else ask it as a normal turn |
| (while running) | a step or wait with no other line for 15 seconds prints `still running`; without `--until-done` or `--json`, the run or drive prints `still working` every 15 seconds before it prints its receipt | |

<!-- include: examples/docs/chat/ch2/until-done.session -->
```text
/mode auto-edit
/task-tree run Write NOTE.md naming the test command, check it, then sum up --until-done
/tasks
/merge-task bg-1
/task-tree drive --until-done
```

<!-- verified-by: examples/docs/chat/ch2/until-done.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/until-done.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/until-done.ts timeout=120 -->
```text
/task-tree run --until-done:
  step 1: planned 3 nodes and dispatched the first wave
  step 2: started check (background)
  step 3: ran final (direct)
  not done (merge_pending): 2 of 3 nodes done
  merge: draft -> /merge-task bg-1
  continue: /merge-task bg-1, then /task-tree drive --until-done
/tasks: bg-1 coder done
/tasks: bg-2 researcher done (read-only)
  said: NOTE.md names `npm test`, which matches package.json.
/tasks: bg-3 direct done (read-only)
/merge-task bg-1: main agent ran file_write ok
/task-tree drive --until-done:
  done: 3 of 3 nodes done
```

### Dependent lanes

| The node depends on a lane that | Its lane starts from |
| --- | --- |
| changed files in its checkout | a commit of that checkout as it is, uncommitted and untracked files included (ignored files are not), made through a scratch index so the checkout, its index and its branch do not change; several such lanes are combined |
| went through `/merge-task` | your workspace's current files, your uncommitted and untracked ones included (ignored ones are not) |
| was applied in part by its latest `/merge-task` | nothing: the node waits, and a direct start is refused with `dependency_applied_in_part:<id>`. `/tasks` names the files left; `/merge-task <id>`, then `/task-tree drive --until-done` starts the lane from the workspace |
| changed nothing, such as a researcher, society or direct node | `HEAD` |
| changed files whose checkout is gone, unmerged | nothing: the lane does not start, `dependency_worktree_missing:<id>`. No command runs a done lane again, and planning the same task again can reuse that lane. Run `/merge-task <id>`: its merge turn applies what the lane's artifact recorded (the diff of tracked files, cut at 6,000 characters; an unstaged new file's content went with the checkout), then `/task-tree drive --until-done` starts the lane from the workspace (for a lane that made new files and whose every merge changed nothing, see the next row) |
| made new files it did not stage, lost its checkout, and every `/merge-task` of it changed nothing (`no_changes`) | nothing while your workspace lacks those files: the lane does not start and the tree is not done. With `--until-done`, the `why` line names the lane, its node, how many of its new files are missing and the first three, such as `check: dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace (NOTES.md)`. `continue` is `/code <that node's objective>`, which has the main agent redo the work in your workspace, then `/task-tree drive --until-done`, which starts the lane from the workspace. A merge that applied only the lane's other files is `applied in part` instead. When `omega chat` runs in a subfolder of its repository, a new file inside the subfolder is named from the subfolder and looked for there, where `/code` writes it. A lane with a file outside the subfolder has its files named from the repository root, which the `why` line prints (`1 new file not in the workspace, 1 outside it; paths from the repository root "/work/project" (NOTES.md)`), and `continue` is `cd /work/project && omega chat, then in that chat /code <objective>, then in this chat /task-tree drive --until-done`: start `omega chat` at the root as you started this one, run the `/code` there, then drive here. A `/code` in the subfolder cannot bring such a file back: that holds for its file tools, and for its shell commands under the default `OMEGA_SHELL_CONFINEMENT=auto` (macOS Seatbelt and Linux Landlock), unless the repository is inside a temporary folder (`$TMPDIR`, `/tmp`, `/var/tmp`), which the confined shell may also write. Where shell confinement is off or unavailable, an approved shell command could write outside the subfolder. `/merge-task` from the subfolder names a lane's changes outside it, with the same `continue` line |
| changed the same lines as another dependency | nothing: the lane does not start, `dependency_base_conflict:<lanes>`. Merging only one leaves the other in conflict with your workspace, so `/merge-task` every lane it names (each merge turn applies its change to the workspace as it is), then `/task-tree drive --until-done` starts the lane from the workspace |
| changed files, in every case above | the lane's diff is its own change on top of that work: merge the dependency first |

<details><summary>Source</summary>

The loop is `driveTaskTreeUntilDone` (`packages/cli/src/chat/task-tree-run/until-done.ts:169-222`), with its defaults at `packages/cli/src/chat/task-tree-run/until-done.ts:17-29` and its last lines at `packages/cli/src/chat/task-tree-run/until-done.ts:281-293`. Its `continue` line is `continueCommandFor` (`packages/cli/src/chat/task-tree-run/until-done.ts:360-408`), which after a `dependency_base_conflict` or a `dependency_worktree_missing` names each `/merge-task` first, and after a `dependency_new_files_missing` each lane's `/code <objective>` (`packages/cli/src/chat/task-tree-run/until-done.ts:457-461`), run from the repository root for a lane with a file outside a subfolder workspace (`packages/cli/src/chat/task-tree-run/until-done.ts:415-421`). The command runs it at `packages/cli/src/chat/task-tree-run/until-done-command.ts:169-271`, and the bounded run's end lines are `packages/cli/src/chat/task-tree-run/until-done-command.ts:123-148`; a run that saved no tree continues with `/tasks` when it was stopped after its lanes started (`packages/cli/src/chat/task-tree-run/until-done-command.ts:84-102`). The flags are parsed at `packages/cli/src/chat/task-tree-surface/input.ts:143-145` (drive) and `packages/cli/src/chat/task-tree-surface/input.ts:239-241` (run), and `--budget-ms` alone is refused at `packages/cli/src/chat/task-tree-surface/input.ts:202-204` and `packages/cli/src/chat/task-tree-surface/input.ts:283-285`. A review node's read-only lane is `taskTreeLaneAgentId` (`packages/cli/src/chat/background-worktree-base.ts:37-43`); where a lane starts is `taskTreeLaneBaseFor` (`packages/cli/src/chat/background-worktree-base.ts:94-145`), built by `commitTaskTreeLaneBase` (`packages/cli/src/chat/background-worktree-base.ts:269-308`) through `snapshotCheckout` (`packages/cli/src/chat/background-worktree-base.ts:311-328`), and applied when a lane starts at `packages/cli/src/chat/background-runtime.ts:1468-1477`. A merged lane's new files are its recorded `??` paths (`packages/cli/src/chat/background-worktree-base.ts:131-135`), looked for at `packages/cli/src/chat/background-worktree-base.ts:276-277` by `taskTreeMissingNewFiles` (`packages/cli/src/chat/background-worktree-base.ts:198-215`), each where its name points (`taskTreeWorkspacePath`, `packages/cli/src/chat/background-worktree-base.ts:188-191`), and named by `taskTreeNewFilesMissingReason` (`packages/cli/src/chat/background-worktree-base.ts:163-170`).

</details>

## A team works a task inside chat

This example runs the loop in a small git project whose tests run with `npm test`.

<!-- include: examples/docs/chat/ch2/team.session -->
```text
/mode auto-edit
/task-tree run Add a CONTRIBUTING.md that tells contributors how to run the tests --route elastic --wait-ms 2000 --max-steps 6
/tasks
/merge-task bg-2
/task-tree drive --wait-ms 2000 --max-steps 6
/task-tree
/diff
```

`team.ts` pipes the session into `omega chat --json` with a scripted model and prints receipt summaries, not screen output. The planner, lanes, worktree, approval gate and tools run.

<!-- verified-by: examples/docs/chat/ch2/team.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/team.ts timeout=120 -->
```text
/mode auto-edit: auto-edit — file edits auto-approved; delete & shell still ask
/task-tree run: 3 nodes, waves survey -> draft -> check
  survey researcher researcher lane done          bg-1
  draft  coder      coder lane      merge_pending bg-2
  check  reviewer   researcher lane done          bg-3
  stopped: drive_merge_pending; verified: false
/tasks: bg-1 researcher done (read-only): file_read ok
/tasks: bg-2 coder done (worktree omega/chat/<session>/bg-2-<uuid>): file_write ok
/tasks: bg-3 researcher done (read-only): file_read ok, inspect_background_tasks ok
  said: bg-2 names `npm test`, which matches package.json. It is not merged yet: run /merge-task bg-2.
/merge-task bg-2: main agent ran file_write ok
  said: Applied CONTRIBUTING.md from bg-2. It tells contributors to run `npm test`.
/task-tree drive: survey done, draft done, check done; complete: true
/task-tree: 3 of 3 nodes done; complete: true; verified: false
/diff: CONTRIBUTING.md (new, 4 lines added)
```



1. `/mode auto-edit` approves file edits; deletes and shell commands still ask.
2. The planner split the work into `survey` (read-only researcher), `draft` (coder) and `check` (read-only reviewer) across three waves.
3. The researcher read `package.json`; the coder wrote `CONTRIBUTING.md` in its worktree; the reviewer checked both and noted the draft was unmerged.
4. The run stopped on `drive_merge_pending`: coder nodes wait for you.
5. `/merge-task bg-2` ran a governed turn that wrote `CONTRIBUTING.md` through the approval gate.
6. The tree finished with `verified: false`, and `/diff` shows the new file.

Without `/mode auto-edit`, both writes are refused because a piped session cannot ask for approval; the test covers both cases.

For a live model, set `OMEGA_LIVE_MODEL` to `vendor:model` with its key, and merge using the IDs `/tasks` prints.

> [!CAUTION]
> This calls the vendor's API and bills your account.

<!-- verified-by: examples/docs/chat/ch2/chat.live.test.ts -->
```text title="Run by the live test, not by CI: calls Vertex AI"
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json \
  node --import tsx examples/docs/chat/ch2/team.ts
```

## Choose how turns run

`/route` sets how the next turns run. In the full-screen terminal the same control is `/workflow`.

| Route | What a turn does |
| --- | --- |
| `auto` (default) | Answers directly. The task tree or a team runs only when you ask for it. |
| `direct` | One agent every time. |
| `organism` | The full task tree; its society nodes run as an elastic crew. Here and on `society` and `elastic` the plan is the planner's plan for your request: only a request about Omega itself gets Omega's workstream contract, the `organism_status` check and the nodes the chat adds to a planned tree ([Plan a task tree](#plan-a-task-tree)). Such a request names Omega, its organism or chat OS, an Omega workspace package or an organism tool, or asks for a map of the chat's own capabilities; when the chat's workspace is Omega's own repository, a routed turn that names the repository, or one of its modules as a path (`packages/core/src/memory.ts`), a hyphenated module name (`chat-command`) or "the memory package", counts too, but a module name as a bare word ("core", "memory", "gateway") does not. A request that names neither Omega nor one of its modules, such as "fix the bridge fast", "complete handover doc" or "Audit diagnostics", is not about Omega. A `workstreamContract` that a `run_task_tree` call passes counts only when the call's own task is about Omega. For any other request with no planned tree, the chat runs a generic tree: inspect, then integrate, with research, implement, review or coordinate nodes when the request calls for them. Line mode (without `--json`) prints the plan before its first lane starts, with `added by Omega: <why>` under each node the chat added; the receipts keep the label. |
| `society` | A fixed-roster team for explicit delegated work. In line mode (`--no-tui`, or piped) the task tree plans the request and each society step of that plan runs one fixed-roster team, or the parallel teams below; the full-screen terminal runs the team directly for a turn its router does not send to the task tree. The chat derives parallel teams only for a request about Omega. On the workstream plan Omega builds itself for a distributed-worktree or a parallel roadmap and benchmark request, its society integration runs one team per Omega workstream (3 or 2). On a planned tree, a society step that is not an integrator or recommend step runs one team per workstream step it depends on; a planner's integrator or recommend step does not fan out, and a node the chat added to a planned tree does not fan out or seed a team. Teams a tool call names in `parallelTeams` (up to 4) run as given on a fixed-society step, for any request, an integrator included; an elastic step drops them. |
| `elastic` | The recommended multi-agent route: an adaptive team sized to the work. Line mode plans the request with the task tree, as for `society`, and each society step runs one elastic team. |

`/route last` prints the last routing receipt. Aliases: `single` (`direct`), `task-tree` (`organism`), `fixed` (`society`), `team` or `parallel` (`elastic`).

On `auto`, a turn reaches the task tree only when requested explicitly ("use the task tree", "put this in background lanes", "split this across agents", "use the society"); negations, feature questions and code identifiers do not count. `OMEGA_CHAT_ORGANISM_AUTO=1` or `/route` (`organism`, `society`, `elastic`) opts into complexity routing.

Starting a task tree needs consent. In the full-screen terminal, an explicit request, multi-agent route or team replies count as consent unless the directory runs reduced; otherwise a card asks. Piped sessions decline and require `/task-tree run`. Consent to plan does not approve lane edits or commands.

<details><summary>Source</summary>

The routes, aliases and descriptions are `packages/cli/src/chat/workflow-route-override.ts:3-74`, and what line mode does on a team route is `packages/cli/src/chat/workflow-route-surface.ts:22-32`. Whether a request is about Omega is `taskTreeRequestConcernsOmega` (`packages/cli/src/chat/task-tree-planning-intent.ts:137-171`), with Omega's repository and the code-like forms of its module names at `packages/cli/src/chat/task-tree-omega-workspace.ts:67-122`; a tool call's contract is checked against its own task at `packages/cli/src/chat/task-tree-planning-intent.ts:173-186`, applied at `packages/cli/src/chat/task-tree-run/input.ts:89` and `packages/cli/src/chat/task-tree-dispatch/dispatch.ts:137-141`; the generic tree is `packages/cli/src/chat/task-tree-plan-fallback.ts:89-165`; the nodes the chat adds are labelled at `packages/cli/src/chat/task-tree-plan-origin.ts:44-75`, and line mode prints the plan at `packages/cli/src/chat-command/member-tool-bridge.ts:61-74` from `packages/cli/src/chat/task-tree-plan-origin.ts:83-101`. Parallel teams, named or derived, are chosen at `packages/cli/src/chat/task-tree-society-parallel-teams.ts:71-159`. The explicit-request rule is `packages/cli/src/chat/organism-workflow-choice/explicit-request.ts:3-24`, with the capability questions at `packages/cli/src/chat/organism-workflow-choice/explicit-request.ts:158-172`, and the signal opt-in, by variable or by route, `packages/cli/src/chat/organism-workflow-choice/auto-route.ts:1-23`, applied in line mode at `packages/cli/src/chat-command.ts:2449-2450` and in the full-screen terminal at `packages/cli/src/chat/tui/live-controller.ts:9149`. The orchestration consent is `packages/cli/src/chat/approval-gate.ts:425-485`, bound to the turn at `packages/cli/src/chat/tui/live-controller.ts:5424-5429`.

</details>

## Teams inside the full-screen terminal



- `/society-mode on|elastic|auto|off` controls team replies (bare `/society-mode` toggles). In `auto`, a zero-call heuristic picks one agent, a fixed team or an elastic team. `--society-auto`, `--no-society-auto` and `OMEGA_SOCIETY_AUTO=1|0` set the launch default.
- `/society-mode status` shows the route; `/society-mode last` prints the last routing receipt.
- A fixed team runs `runSocietyTree` with a recalled, model-derived or default roster (`manager`, `researcher`, `implementer`, `critic`), stopping in-flight calls once the result is final (as in `delegate_to_society`).
- An elastic team runs one member per independent part through `runElasticSociety`, then joins the answers.
- `/talk <role>` directs messages to one member while keeping team replies on; bare `/talk` lists members, and `/talk all` (`off`, `none`) resets.
- `/society-config depth <0-4>` and `/society-config agents <n>` cap split depth and member count.

Short questions get a direct answer regardless of team mode. In the full-screen terminal, a zero-call check reads your typed words before any team starts. Messages of 14 words or fewer (such as "What happened?", "status" or "how's it going?") go to one agent when they contain no file, link, `@` mention, work order, or planning/analysis words ("debug", "compare", "review", "pros and cons"); "What are the pros and cons of these two caching approaches?" still goes to the team. Under `/society-mode on|elastic` and team-mode `/route society|elastic` turns, chat prints `answered directly — conversational question — answered directly, no agents assigned. Say "use the team" to fan this one out anyway.` Under `/society-mode auto`, one agent answers with no notice. Recalled facts and added context do not count toward the 14 words.

Include "use the team", "fan this out", "in parallel" or "split this up" to lift the short-question check for that turn. Requests that edit files or run commands also go to one agent because team members are read-only, even if you ask for the team; chat prints `answered directly — this task changes files or runs commands, and team members can only read, so one agent does it.` instead. `delegate_to_society` applies the same check and refuses conversational tasks with `This is a conversational turn — answer it directly. delegate_to_society is for decomposable multi-lane work.`

Through `delegate_to_society`, members use read-only tools, call `ask_member` and run in parallel waves (default 4, max 32, via `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY`). Unrequested delegation asks first ("Delegate this to a team of agents: …") and declines in piped or `--json` sessions outside `full-access`. Member tool calls use the same approvals.

A member's `FORGED_TOOL:` tool is saved after its offline, read-only tests pass and any approval card settles ([team tools](mcp-plugins-and-skills.md#let-the-agent-build-its-own-tools)).

Teams recall prior verified solutions and save newly verified ones. Runnable code blocks are checked by exit code rather than model judgment: `node` runs confined, while `bash` and `python` require `OMEGA_SOCIETY_VERIFY_UNCONFINED` (below). Failed results are not saved; unchecked answers (no runnable code, or unrun `python`/`node` on Linux) stay unverified hints. A team without a usable plan says so and saves nothing (`brainContribution` records why).

While running, a one-line summary appears and ⌃A opens Society Watch (per-member tool calls and final line). The plan checklist draws glyphs from task-tree receipts, and `OMEGA_SOCIETY_TREE` keeps the full live tree visible.

Preview without a key via `omega chat --tui --demo`, `/society-mode on` and any prompt, or walk through a real change in the [terminal agent tutorial](../tutorials/terminal-agent.md). `/society` inspects team setup in both modes; `/society form --goal <text>` previews a formation without launching it.

<details><summary>Source</summary>

The society launch defaults are `packages/cli/src/chat/tui/live-controller.ts:1694-1719`; the gate is `packages/cli/src/society/engagement-gate.ts:1-9`. The roster is `packages/cli/src/society/roster.ts:1-24` and the static team wraps `runSocietyTree` (`packages/cli/src/society/run-society.ts:1-9`). The elastic team is `packages/cli/src/society/elastic-turn.ts:1-17` and calls `runElasticSociety` at `packages/cli/src/society/elastic-turn.ts:453`. `/society-mode` and `/talk` are parsed at `packages/cli/src/chat/tui/slash.ts:771-798`; `status` shows the route at `packages/cli/src/chat/tui/App.tsx:3662-3666`, and `/talk` is handled at `packages/cli/src/chat/tui/App.tsx:3721-3758`. The delegation wiring is `packages/cli/src/chat/delegate-society-wiring.ts:1-24` and `packages/cli/src/chat/delegate-society-wiring.ts:282`; the fan-out limits are `packages/core/src/fan-out-limits.ts:46-55`, and an out-of-range value throws at `packages/core/src/fan-out-limits.ts:69-78`. The shared brain is `packages/cli/src/society/brain.ts:1-10` and the execution check `packages/cli/src/society/execution-verifier.ts:1-15`; what a team saves, whether it is marked verified, and the skip of a substituted plan, is `packages/cli/src/society/society-turn.ts:533-587`, and for the elastic team `packages/cli/src/society/elastic-turn.ts:634-666`; the note on a substituted plan's answer is `packages/cli/src/society/society-turn.ts:589-593`, and the elastic team's `packages/cli/src/society/elastic-turn.ts:578-583` and `packages/cli/src/society/elastic-turn.ts:629`. The tool line and its tests: `packages/cli/src/society/society-turn.ts:304-313`, `packages/cli/src/chat/forged-tool-tests.ts:1-123` (the budget refusal at `:147-153`), `packages/cli/src/chat/forged-tools.ts:166-245`. The demo's scripted team run is `packages/cli/src/chat/tui/mock-controller.ts:68-111`. The views are `packages/cli/src/chat/tui/components/TodoPanel.tsx:2-6`, `packages/cli/src/chat/tui/components/CrewStrip.tsx:2-9`, `packages/cli/src/chat/tui/components/SocietyWatchOverlay.tsx:1-12`, `packages/cli/src/chat/tui/App.tsx:5739-5747` and the ⌃A binding `packages/cli/src/chat/tui/keybindings.ts:56`. The short-question check is `isConversationalTurn` (`packages/cli/src/society/engagement-gate.ts:224-265`), with its 14-word limit at `packages/cli/src/society/engagement-gate.ts:181` and the phrases that lift it at `packages/cli/src/society/engagement-gate.ts:136-139`; the plan applies the read-only check and then the short-question check to the typed words at `packages/cli/src/society/engagement-gate.ts:275-298`, and the read-only check is `packages/cli/src/society/read-only-team-floor.ts:160-181`. The terminal builds the plan and prints the notice at `packages/cli/src/chat/tui/live-controller.ts:9717-9751`, and keeps a "use the team" turn under `/route society` or `/route elastic` in its own team at `packages/cli/src/chat/tui/workflow-task-tree-entry.ts:36-44`. The `delegate_to_society` refusal is `packages/cli/src/chat/delegate-society-wiring.ts:338-347`.

</details>

## Schedule a prompt

In the full-screen terminal, `/schedule` runs a prompt later, on a repeat, or when something happens:

- `in <duration>` and `every <duration>`, with durations such as `30s`, `5m`, `2h` or `1d`, and `at <time>` with an ISO time.
- `when-file <path>` fires once the file exists, and `when-url <url>` once the URL answers with a 2xx status.
- `when <command> then <prompt>` fires once the command first exits 0. The sandbox checks the command when you create the schedule: a refused command is not scheduled, and a risky one asks you first. Each run checks it again, and a refusal stops the schedule.
- `on-event <name>` fires on `/schedule fire-event <name>`.
- `list` shows the schedules, and `cancel <id>` removes one.

A plain prompt that fires runs as a turn and sends a `schedule-fired` notification in full-screen chat. The foreground model can schedule through the approval-gated `schedule_task` tool (high risk). Line mode queues fired prompts for turns, not control answers.

Line mode stores `in`, `at`, `every` and `on-event` schedules in `.omega/scheduled-tasks.json`. It checks for due tasks at startup and at input boundaries. The text-mode firing banner means the prompt was queued; a buffered operator line can run between scheduled turns. Line mode has no monitors or `fire-event`.

### Scheduled tasks run prompt text only

| What to run | What you see and what to do |
| --- | --- |
| In `omega chat` or `omega chat --no-tui`, enter `/schedule in 5s /help`. In line mode, enter `/schedule list` after five seconds. | A scheduled prompt whose first non-space character is `/` is skipped when due. Text mode reports: `Scheduled task skipped: a scheduled task runs prompt text only, so its slash command (/help) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.` |
| To check a quick-shell line, enter `/schedule in 5s !echo hello`. In line mode, enter `/schedule list` after five seconds. | A scheduled prompt whose first non-space character is `!` is also skipped. Text mode reports: `Scheduled task skipped: a scheduled task runs prompt text only, so its shell line (!echo) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.` This rule applies to the prompt after `then`, not to the command that a `when` monitor checks. |
| Check `/schedule list` after the skip. | The skip consumes a one-shot or advances a recurring task to its next time. It emits no `task:<id>` completion event, so dependent tasks do not fire from the skip. `omega chat --no-tui --json` skips it without a notice record. Run `/help` directly for command output, or create a replacement such as `/schedule in 5s Summarize the project README`. |

<details><summary>Source</summary>

The grammar is `parseScheduleCommand`, `packages/cli/src/chat/scheduler.ts:78-157`. Firing, and the sandboxed command run, are `packages/cli/src/chat/tui/live-controller.ts:5034-5103`; every schedule is created through `packages/cli/src/chat/tui/live-controller.ts:5104-5116`, which checks a command at `packages/cli/src/chat/schedule-monitor-admission.ts:93-126`. The model's tool is `packages/cli/src/chat/schedule-tool.ts:1-84`. Both terminals keep schedules in `.omega/scheduled-tasks.json` in a trusted folder; in any other folder they stay in memory for the session (`packages/cli/src/chat/tui/live-controller.ts:5030-5033`). Line mode writes the file, in a trusted folder only, in `packages/cli/src/chat/schedule-surface.ts:49-80`, checks it at `packages/cli/src/chat-command.ts:2049-2108`, and answers a bare `/schedule` with `packages/cli/src/chat/schedule-surface.ts:104-145`.

</details>

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `/task-tree run --route <route>` | `elastic`, `society`, `background`, `direct`, `auto` | `elastic` | Which nodes the drive advances: `elastic` runs background lanes, then direct nodes, then society nodes as an elastic crew; `society` runs society nodes as fixed teams; `background` and `direct` advance only those lanes; `auto` is a fixed-society compatibility route |
| `/task-tree run --wait-ms <n>` | whole number | `0` | How long the run waits for fast lanes, at most 2000 ms |
| `/task-tree run --max-steps <n>` | whole number | `3` | How many drive steps follow the dispatch, at most 6 |
| `/task-tree run --max-launches <n>` | whole number | `3` | How many newly unblocked lanes one step may start, at most 4. `/task-tree drive` takes these four flags too |
| `/task-tree run --until-done` | flag | off | Stops when every node is done or a limit is reached. Prints one line per node state change; with `--json`, one `taskTreeProgress` record per line, the outcome last. With it, `--max-steps` is the whole command's step budget (`24`, at most 100) and `--wait-ms` the longest wait between checks (`1000`, at most 10000). `/task-tree drive` takes it too |
| `/task-tree run --budget-ms <n>` | whole number | `900000` | The `--until-done` time budget, at most 4 hours: no new step starts after it, and a step already running finishes first. Refused without `--until-done`. `/task-tree drive` takes it too |
| `/task-tree drive --receipt-id <id>` | receipt id | the latest tree | Which tree to continue; `/task-tree --receipt-id <id>` shows one |
| `/route <route>` | `auto`, `direct`, `organism`, `society`, `elastic` | `auto` | How the next turns run, as in the table above |
| `/mode auto-edit` | permission mode | `default` | Lets file edits through the approval gate. A lane can use it only if the mode was active when that attempt started, continued, or resumed. |
| `OMEGA_BACKGROUND_LANE_VERIFY` | `1` or unset | unset | `1` removes the background run's skeptic skip, if its runtime has a verifier. The model skeptic reviews completion claims, not a correctness guarantee. With the model skeptic, each checked answer adds one model call; an objection or a failed skeptic call can add repair and recheck calls. Leave the variable unset (or remove it) to keep the background skip. [Foreground check-call details](index.md#answer-display-and-check-calls) |
| `OMEGA_WORKTREE_SWEEP_MAX_AGE_H` | hours | `24` | The age after which an unprotected worktree is swept |
| `OMEGA_CHAT_ORGANISM_AUTO` | `1` or unset | unset | `1` routes turns to the task tree on complexity signals, not only when you ask |
| `--society-auto`, `OMEGA_SOCIETY_AUTO` | flag; `1` or `0` | off | Starts the full-screen terminal with team replies on `auto` |
| `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` | whole number from 1 to 32 | `4` | How many team members run at once; any other value stops the chat at startup |
| `OMEGA_SOCIETY_MAX_WALL_CLOCK_MS` | whole number of milliseconds from 1 to 2147483647 | `1800000` | The total time of a fixed team's reply: roster, members and synthesis; any other value fails the reply with an error that names the variable |
| `OMEGA_SOCIETY_SHARE_TOOLS` | `1` or `0` | `0` | `1` lets a fixed team's members share a tool one of them writes on a `FORGED_TOOL:` line with its tests. The plane publishes the tool if its tests pass, even without `"publish": true`. Its tests and calls run confined, as the paragraph under this table says. The terminal passes no approval handler, so each call of a shared tool is refused, and a member that runs through the chat's tool runner sees it as advisory text only |
| `OMEGA_SOCIETY_VERIFY_UNCONFINED` | `1` or `0` | `0` | `1` lets the execution check run `bash` and `python` answers, with no approval, and chat says so at startup (on stderr with `--json`). They inherit only `PATH`, `HOME` and temp variables, and have network. `bash` runs in the workspace: it reads any file you can (on macOS the kernel denies `~/.ssh`, `~/.aws`, `~/.gnupg` and `~/.config/gcloud`, unless `OMEGA_SHELL_CONFINEMENT=off`) and writes the workspace and temp folders on macOS (Seatbelt) and Linux 5.13+ (Landlock), or anywhere you can without kernel confinement (`OMEGA_SHELL_CONFINEMENT=off`). `python` runs on macOS only, in its own temp folder: it reads any file you can and writes only there and in temp folders. With `0`, empty or unset, they are not run and the answer stays unverified. `node` answers run either way, only confined: in their own temp folder, reading only it, with no network and only `PATH`, `HOME` and temp variables; where the host cannot hold that (Linux or Windows with Node older than 25) they are not run. Any other value is refused with an error that names the variable and the values it takes: line-mode chat stops at startup, and the full-screen chat says so at startup, fails a team run that would check its answers, and answers `TUI-BRIDGE-001` to the slash commands it runs offline when its session failed to start |
| `OMEGA_SOCIETY_TREE` | set or unset | unset | Keeps the full live team tree on screen |

Shared tools' tests and calls run model-written code as `node` subprocesses in one temp folder; each can read the others' scripts. They inherit only `PATH`, `HOME` and temp variables (on Windows also `SystemRoot` and `WINDIR`). Access depends on the platform:

- **macOS:** it reads only that folder (Node's permission model). The kernel (Seatbelt) also denies it every socket and these home credential paths: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, `~/.netrc`, `~/.docker`, `~/.kube`, `~/.git-credentials`, `~/.config/gh`, `~/.npmrc`, `~/.pypirc` and `~/.azure`. It has no network, unless a home path contains a double quote or backslash: Seatbelt is then off, and with a permission-capable Node older than 25 the report says `HAS network`.
- **Linux and Windows:** only Node's permission model limits its reads to that folder, not the kernel. Node documents that model as a seat belt for trusted code, not as protection from malicious code. With Node 25 or later it has no network; with an older Node it has network, and Omega prints a warning once.
- **A `node` without the stable `--permission` flag** (older than 22.13, or 23.0 to 23.4): on Linux and Windows the code does not run, because nothing can limit its reads. On macOS it runs with the kernel's denials only.

Omega gives shared tools no network wherever the host can refuse it, so a tool that needs the network is written by hand and registered as an ordinary tool ([Tools](../components/tools.md)). For untrusted tool code, run Omega in a container or a VM, or use the [Docker sandbox](../components/sandbox.md#dockersandbox).

<details><summary>Source</summary>

The protected paths and the network rule: `packages/cli/src/society/share-tools-sandbox.ts:51-64`. The command it builds: `packages/cli/src/society/share-tools-sandbox.ts:170-198`. What it reports, the refusal and the warning: `packages/cli/src/society/share-tools-sandbox.ts:200-253`. The turn builds it for both the tests and the calls at `packages/cli/src/society/society-turn.ts:129-133`.

</details>

The run's other bounds: an elastic node gets 6 members by default and at most 8, runs 3 at a time by default and at most 6, and a delegated team recurses at most 4 levels deep.

Team members ask each other. The fixed team (`/route society`, `/task-tree run --route society`, team replies) and a `delegate_to_society` delegation run with core's `askMember: true`: up to 2 asks per member per subtask, with up to 60 seconds to wait for each reply, or less if the subtask's time runs out first.

The read-only member runner offers the ask as the `ask_member` tool, in line mode as in the full-screen terminal; a member that cannot ask is told why in one line. These teams run no peer review rounds (`maxPeerRounds: 0`). Elastic crew members do not ask each other, and are told so.

### Remote agents in the chat

A remote A2A agent joins the roster from your own config only: save `{"kind":"remote-a2a","id":"research-peer","name":"Research peer","instructions":"...","a2a":{"agentCardUrl":"https://example.test/.well-known/agent-card.json","endpointUrl":"https://example.test/a2a","auth":{"bearerTokenEnv":"RESEARCH_PEER_TOKEN"}}}` as `~/.omega/agents/research-peer.json` (the `agents` folder of your Omega home).

- A repository's `.omega/agents` file that defines one is ignored, and the chat names the file when it starts.
- The host must be `https`, or `http` on this machine.
- The token stays in the host environment and goes only to that host; its variable cannot be a model provider's key or an `OMEGA_` name.
- A task you send to a remote agent with `/delegate` or `/background` goes without an approval prompt; a lane the model starts goes through the approval gate like any `start_background_task` call.
- The peer gets the task text, not the conversation or your files.
- `OMEGA_LOCAL_ONLY=1` and `OMEGA_OFFLINE=1` stop every request to a remote agent, and `/privacy` lists each one with its host and key variable.
- Remote agents are read-only and do not join society teams; `/task --json` shows the peer's task and context ids.

## How it behaves under failure

- Unknown sub-agents are refused: `/delegate reviewer <task>` returns `status: "unknown-agent"` with valid agent names.
- Valid AgentSpec JSON files in `.omega/agents` join the roster under their `id` (listed by `/agents`, `/society`, `/society plan`, `/society form`). They share chat's model and sandbox, read-only unless `tools` names chat tools (which keep the approval gate). Duplicate `id`s are skipped, `.claude/agents` files are listed only, and loading requires a trusted directory.
- Outside git, coder lanes run read-only (`worktreeUnavailableReason: "not_git_workspace"`, suggesting `git init`) and still need merge review.
- Disallowed lane tool calls record `ok: false` with a reason (such as `approval`) while the lane continues.
- Invalid planner output (non-JSON, under two nodes, unknown dependency, cycle) falls back to a minimal inspect-then-integrate tree.
- Piped sessions decline turn-triggered task trees (no approval channel); `/task-tree run` still works.
- `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` outside 1–32 exits at startup with `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY must be an integer between 1 and 32`.

Docs tests cover these cases with the offline backend or scripted model.

## Limits

> [!WARNING]
> **Limits.**
>
> - The task tree dispatches and drives work but does not verify it, and an elastic team's check only confirms the answer is not empty.
>
>   Review lanes and merge review are how results are checked.
>
> - Past a chat budget, no further society-route or task-tree member starts; `delegate_to_society`, `plan_task_tree` and `wide_research` are unbound.
>
> - Kernel read confinement of secret paths is macOS Seatbelt (or an optional Linux mount namespace); on Linux 5.13+ Landlock confines shell writes, and hosts without Landlock fall back to the [command-line check](approvals-and-safety.md).
>
> - In the full-screen terminal, `/background <spec id> <task>` starts a `researcher` lane with the whole text as its task; use line mode (`--no-tui`).
>
> - The full-screen views and the full-screen `/schedule` are described from the source; the docs tests drive line mode.
>
## Related

<!-- cards -->
- [Society](../orchestration/society.md): `runSociety`, `runSocietyTree` and the mesh bus the chat's teams are built on.
- [Scale workers elastically](../how-to/multi-agent/scale-workers-elastically.md): `runElasticSociety`, which runs the chat's elastic teams.
- [Let a model delegate](../how-to/multi-agent/let-a-model-delegate.md): `delegate_to_society` in your own agents.
- [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md): the library's task tree, which accepts a node only when your check passes.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Slash commands](slash-commands.md): every command, with what it sends to the model.
- [MCP servers, plugins and skills](mcp-plugins-and-skills.md): give the team more tools.
- [Customize the terminal agent](customize.md): theme, keys and notifications for long runs.
<!-- /cards -->
