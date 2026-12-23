# Callbacks — the complete event contract

> **Status: some counts and citations in this document predate the observation-spine merge and are being re-checked. Read this box first.**
>
> - **It was measured on a hosted Future AGI runtime rig before the observation spine merged here.** The spine has since merged: `observation-kinds.ts`, `nested-observation.ts` and the 494-line `observations.ts` are all in `packages/core/src/harness-os/managed/agent-loop/`. §0 used to say the opposite; it is rewritten below.
> - **Expect the agent-loop line numbers to move** until the re-check against the current `executor.ts` and `observations.ts` in that directory is done.
> - **Corrected now:** §0, which was wrong; the declared counts, which were right when measured and are stale now (111 trace kinds, not 103; a `show` allowlist of 31, not 29; 16 task-event types, not 15); and every citation. A core citation now resolves in this repository at the line shown. A hosted-runtime citation names the file only, because no line in a private repository can be checked from this one.
> - **Not re-measured:** every count and timing from runs C1, S1, V1 and V2. They were taken on a hosted Future AGI daemon with a live model, and they describe that rig.
> - **What needs hosted Future AGI runtime or a compatible hosted server:** lane 4 (SSE, §2.2), the daemon subscription (§3.2), the SSE and SDK consumers against a real server (§3.3, §3.4), and the society measurements in §5 and §6.
> - **Code blocks.** §3.1 is included from a file this repository's tests run: a core unit test. The blocks in §3.2, §3.3 and §5.3 were executed on the hosted Future AGI runtime rig and nothing in this repository runs them, so they are shown as plain text. So are the recorded observations and outputs.

**What a host can subscribe to, what actually arrives, and what does not.**

Every row in this document was observed on a real run. Nothing here is transcribed from a type
declaration. Where a type declares an event that never fires, the row says so instead of describing
it as if it worked — that failure mode is why this document exists: `TraceEventKind` declared 103
kinds when these runs were taken (111 in this repository today), and for a long time a host received
**zero** of them, because the seam that projects them was never wired.

Five run IDs are referenced throughout:

| Run | What | Rig | Artifact |
|---|---|---|---|
| **C1** | one chat turn, one tool call | real OS daemon (hosted runtime), Codex OAuth (`auth_mode: chatgpt`), `gpt-5.6-terra`, real HTTP + SSE, SDK consumer | `cb-chat.json` |
| **S1** | one society delegation, 3 concurrent members | same rig, raw-SSE consumer | `cb-society.json` |
| **K1** | core-only drive, scripted provider, no daemon | `packages/core/dist`, hermetic | `core-subscribe.mjs` (never committed; see §9) |
| **V1** | verification pass 1 — §3.2/§3.3/§3.4/§5.3 snippets executed verbatim; one delegation with 2 dispatched members + 1 refused lane, then a second chat conversation on the same daemon | same live rig | `verify-doc.json` |
| **V2** | verification pass 2 — identical rig and prompt to V1, 29 claims asserted including 8 added after V1 | same live rig | `verify-doc2.json` |

C1, S1, V1 and V2 hit a live model over the network. K1 is hermetic — the executor, the trace, the
projection and the sink are real; only the model is scripted. §8 lists every claim, its result, and
what V1 and V2 forced this document to change. None of the artifacts above is committed to this
repository.

---

## 0. Where this is true

The observation spine is **in this repository.** This check prints the path:

```sh
ls packages/core/src/harness-os/managed/agent-loop/observation-kinds.ts
```

What that means for each section:

- **§2.1, §3.1, the observation-lane parts of §4, §5.1–§5.5 and §7.1** describe core code that is
  in this repository, and the citations point at it. The measured counts and timings come from the
  hosted Future AGI runtime rig.
- **§2.3 (durable task events) and §2.4 (`onModelStreamEvent`)** are core, and true here.
- **§2.2 (SSE), §3.2, §3.3, §3.5, the daemon and SSE parts of §4, §5.6 and §7.2–§7.3** describe the
  hosted Future AGI daemon and its HTTP surface. None of that server code is in this repository. §3.4's client
  is internal, not one of Omega's public packages, and the server it talks to is not here either.

### Path convention

A path marked **hosted runtime** lives in the private repository; it is cited by file, with no line number.
Every other citation is repository-relative and resolves here.

EE references are provenance for a measurement, not a dependency: nothing in this repository imports
them, and lanes 1–3 need no EE checkout. Only lane 4 (SSE) is served by the hosted Future AGI daemon.

---

## 1. The four lanes

Narration is not one stream. Four lanes carry different things, at different granularity, with
different durability. Confusing them is the most common bug in this area.

| # | Lane | Source | Durable | Granularity | Who reads it |
|---|---|---|---|---|---|
| 1 | **Trace** | `TraceSink`, 111 kinds | sink-dependent | every internal decision | nobody directly — project it |
| 2 | **Observations** | `packages/core/src/harness-os/managed/agent-loop/observations.ts` | `<stateRoot>/managed/observations.jsonl` | attributed + classified + redacted + bounded projection of the trace | operators, narrating surfaces, metrics |
| 3 | **Durable task events** | `TaskEventType`, 16 values | append-only per-agent task log | task + step lifecycle | the authority for "what happened" |
| 4 | **SSE `/events`** (hosted runtime) | `WorkspaceEvent`, 13 types | mixed (ephemeral frames excluded from the resume cursor) | what the user actually sees | every UI surface |

Plus one **callback** that is not a lane because it is not observable after the fact:
`onModelStreamEvent` (§2.4), the only path that carries assistant **text**.

### The lane rule

A lane may **project downward** (trace → observation → SSE). It may never read upward. A UI must
never subscribe to the trace directly, and the trace must never be reshaped to suit a UI.

### The rule that outranks it

> **Never emit a callback for something that did not happen.**

A fabricated progress line is worse than silence. This codebase shipped a terminal pane that
invented `$` prompts and exit codes around real tool calls; it was the most damaging defect found in
the product. Every "absent" in this document is deliberate: absent means *unknown*, and a host must
render unknown as unknown.

---

## 2. The event catalogue

### 2.1 Lane 2 — the observation spine

**Envelope** — declared as `ManagedRuntimeObservation`
(`packages/core/src/harness-os/managed/agent-loop/observations.ts:95`). Observed verbatim on C1, S1
and K1; the block below is one recorded observation, annotated, not code:

```text
{
  "protocol": "omega-managed-runtime-observation/v1",
  "seq": 35,                       // per-drive, dense, stamped synchronously. ORDER BY THIS.
  "kind": "tool.started",          // one of the TraceEventKind values (103 then, 111 now)
  "narration": "show",             // show | show-degraded | internal | sensitive
  "at": "2026-07-28T08:17:52.9Z",
  "taskId": "task_6ce32455-…",     // durable managed task
  "agentId": "omega-workspace-default-fab62c17af00b2c2d0a206fd",
  "workspaceId": "sbx_54dcea9b-…",
  "processId": "…",                // present only when the host bound a deployed process
  "ownerAccountId": "acc_c939ac…", // absent for unowned/legacy tasks
  "traceId": "trace_48ccc7d5-…",   // runtime correlation
  "runId": "run_4704a4e0-…",       // runtime correlation — THE member key, see §5
  "turn": 0,                       // present only when the event declared one
  "callId": "call_sFteRW…",        // present on tool-scoped events. Lifted OUT of `data`.
  "target": "{\"path\":\".\"}",    // present only when a target was registered — see §5.4
  "textChars": 240,                // DECLARED, NEVER POPULATED — see §7.1
  "truncated": true,               // present only when the byte cap replaced `data`
  "dropped": 1866,                 // present only on the overflow report
  "data": { }                      // redacted, byte-capped projection of the raw payload
}
```

Envelope keys measured on C1 `tool.started`, in order:
`protocol, seq, kind, narration, at, taskId, agentId, workspaceId, processId, ownerAccountId,
traceId, runId, callId, target, data`.

#### 2.1.1 Kinds observed firing

The current kinds are declared by `TraceEventKind`
(`packages/core/src/types.ts:2539-2729`), including the `ModelStreamEventKind` values
(`packages/core/src/types.ts:735-759`), folded into the union at `packages/core/src/types.ts:2633`.
When these runs were taken the union held 103 (93 + 10). **28 distinct kinds were
observed** — 23 on C1, 27 on S1, plus `subagent.failed` on V1. The rest did not fire on these runs —
that does not prove they are dead, only that nothing here exercised them, and a host must not build
a required UI state on an event it has not seen arrive.

Counts are exact, taken from the durable observation files. Each `data` shape below was read off a
real event, not a type.

| Kind | Class | C1 | S1 | Payload highlights (measured) |
|---|---|---|---|---|
| `memory.recalled` | show | 1 | 1 | `{protocol:"omega-managed-memory-recall/v1", ok, tokenBudget:1024, tokensUsed, packed, candidates, droppedCount, dropReasons, durationMs}` — **`durationMs` was 2 (C1) / 5 (S1); it is real, not structurally 0** |
| `run.started` | show | 1 | **4** | `{agentId, sessionId}` — S1 has 4 because each society member's nested run emits its own |
| `run.finished` | show | 1 | **4** | `{toolResults, learningItems, memoriesWritten}` |
| `model.requested` | show | 2 | 13 | `{model, providerId, turn, messageCount, toolCount:34, approximateRequestCharacters, requestShapeCapped, requiredModalities}` |
| `model.responded` | show | 2 | 13 | `{turn, hasToolCalls, hasHandoff}` |
| `tool.started` | show | 1 | 11 | `{name, annotations:{title, readOnly, destructive, idempotent, openWorld, risk, dataClasses, approval, permissions}}` + envelope `callId`, `target` |
| `tool.finished` | show | 1 | 11 | `{name, ok, durationMs, annotations, idempotencyKey, journalStepId, toolFingerprint, journalOccurrence}` |
| `agent.task.delegated` | show | 0 | **3** | `{protocol:"omega-managed-nested-run/v1", nestedAgentId, nestedSessionId, nestedName, nestedToolCount, societyId, societyMemberId, societyMemberRole, societySubtaskId, status:"queued"}` |
| `subagent.started` | show | 0 | **3** | same identity + `{status:"running", queuedMs, concurrentRuns}` |
| `subagent.finished` | show | 0 | **3** | same identity + `{status:"finished", durationMs, contentChars, toolResultCount}` |
| `subagent.failed` | show | 0 | 0 | **1 on V1, 1 on V2**: `{protocol:"omega-managed-nested-run/v1", status:"refused", reason:"mutation_requires_root", nestedRuntimeInvoked:false, societyId, societyMemberId, societyMemberRole, societySubtaskId, objective}` — the host-emitted refusal variant, §5.5 |
| `model.stream.delta` | show (bulk) | 15 | 59 | `{turn, model, kind, content:"[redacted]", metadata:{source:"[redacted]", outputIndex, contentIndex}}` — **carries no text, by design** |
| `runtime.budget_warning` | show-degraded | 0 | 1 | the overflow report, §4.3 |
| `model.stream.raw` | sensitive (bulk) | 45 | 441 | `{turn, model, kind, raw:{type, keys}, metadata}` — already key-summarised upstream |
| `tool.syscall.authorized` | sensitive | 1 | 11 | `{name, decision:"allow", auditEntryIds:[…]}` |
| `agent.contract.evaluated` | internal | 1 | 4 | truncated on every run: `{omittedBytes:23311, omittedKeys:["contract"]}` |
| `run.checkpointed` | internal | 1 | 4 | `{checkpointKind, contextVersion:{…, source:"[redacted]", …}}` |
| `context.assembled` | internal | 2 | 13 | `{turn, estTokens, overheadTokens, pendingHintTokens, evicted, recalled}` |
| `context.reviewed` | internal | 1 | 9 | `{turn, action:"continue", reason, fok, freshStartsUsed, overheadTokens, transientTokens}` |
| `embodiment.recalled` | internal | 2 | 13 | `{turn, hadRecall}` |
| `embodiment.remembered` | internal | 2 | 13 | `{turn, rememberId}` |
| `tool_skill.recalled` | internal | 2 | 13 | `{turn, hadHint, recalledFor:[]}` |
| `curiosity.observed` | internal | 1 | 9 | `{turn, regionKey, rewardTotal, proposed, hadHint}` |
| `pressure.observed` | internal | 1 | 9 | `{turn, regime, controllability, appraisal, changeActionClass, mobilized}` |
| `model.stream.started` | internal | 2 | 13 | `{turn, model, kind, metadata:{providerId}}` |
| `model.stream.tool_call` | internal | 1 | 11 | `{turn, model, kind, toolCall:{id, name, argumentKeys}, metadata}` — **argument *keys* only** |
| `model.stream.completed` | internal | 2 | 13 | `{turn, model, kind, response:{content:"[redacted]", hasToolCalls, hasHandoff, learningSignals, hasRaw}, metadata:{usage:{input_tokens, cached_tokens, output_tokens, reasoning_tokens, total_tokens}}}` |
| `model.adversarial_verify.accepted` | internal | 1 | 4 | `{turn, verificationStatus:"abstained", isolationPolicy, unavailableCapability, verifierMode}` |
| | | **89** | **706** | totals |

**28 distinct kinds** across C1, S1 and V1.

#### 2.1.2 Declared and NOT observed

These 17 are `show`-class — a UI would naturally wait on them — and **none of them fired** on C1, S1
or V1:

`run.failed` · `run.paused` · `run.resumed` · `run.cancelled` · `model.stream.reasoning` ·
`model.stream.retracted` · `tool.approval.requested` · `tool.approval.resolved` · `memory.written` ·
`agent.task.completed` · `agent.society.formed` · `agent.society.deliberation` ·
`agent.society.decision` · `subagent.timed_out` · `subagent.cancelled` ·
`model.adversarial_verify.refuted` · `context.compacted`

Known reasons, where the reason is known:

- **`model.stream.retracted`** fires only when the adversarial verifier *refutes* a terminal turn.
  On C1 and S1 the verifier reported `verificationStatus: "abstained"` on every turn, so no
  retraction was possible. Its behaviour is covered by a core unit test, not by these runs.
- **`agent.society.*`** — no emitter was exercised. A delegation produced `agent.task.delegated` and
  `subagent.*` instead. Do not wait on `agent.society.formed` to draw a society.
- **`tool.approval.*`** — the Workspace Agent's tools resolved `approval.mode: "never"` on both runs.
- **`memory.written`** — no memory write occurred; the SSE lane did emit `memory_write` frames
  (§2.2), which come from the durable task lane, not from this one.

The `show` allowlist is 31 kinds in this repository (29 when these runs were taken), `show-degraded`
12, `sensitive` 3 (`packages/core/src/harness-os/managed/agent-loop/observation-kinds.ts:47`, `:95`,
`:116`), and everything else falls to `internal` **fail-closed** — a kind the table has not been
taught about never promotes itself onto a user's screen
(`packages/core/src/harness-os/managed/agent-loop/observation-kinds.ts:146`).

### 2.2 Lane 4 — SSE `/workspace/conversations/:id/events`

This lane is served by the hosted Future AGI daemon. 13 declared types (the `WorkspaceEvent` union in the hosted Future AGI runtime). Frames are polled and flushed every **150 ms** (hosted Future AGI runtime), so several events can share one arrival timestamp.

| Type | C1 | S1 | Durable `id`? | Payload | Notes |
|---|---|---|---|---|---|
| `status` | 2 | 2 | yes | `{status}` — observed `"active"`, `"done"` | first and last |
| `activity` | 4 | 16 | yes | `{step: ActivityStep}` | the tool card — see below |
| `activity_output` | 1 | 11 | **no (ephemeral)** | `{stepId, stream:"stdout"\|"stderr", chunk, truncated?}` | `chunk` is the current tail — **REPLACE, do not append** |
| `cost` | 4 | 26 | yes | `{costUsd, tokens}` | **cumulative, not deltas.** `costUsd` was `0` on both runs — Codex OAuth has no price table |
| `memory_write` | 1 | 11 | yes | `{memoryWrite:{id, seq, kind, tier, producer, at}}` | |
| `message_delta` | 3 | **76** | **no (ephemeral)** | `{messageId, role:"agent", delta}` | `messageId` was `"<taskId>:live"` on both runs |
| `message_complete` | 1 | 1 | yes | `{message: Message}` — `Message.text` holds the answer (**not** `.content`) | |
| `done` | 1 | 1 | yes | `{}` | terminal |
| `receipt` | 0 | 0 | yes | `{receipt}` | not observed |
| `artifact` | 0 | 0 | yes | `{artifact}` | not observed |
| `approval_request` | 0 | 0 | yes | `{approval}` | not observed |
| `approval_resolved` | 0 | 0 | yes | `{approvalId, decision}` | not observed |
| `error` | 0 | 0 | yes | `{message}` | not observed — a failed *step* surfaced as `activity status:"error"`, not as this |

`ActivityStep` (hosted Future AGI runtime) is
`{id, kind, title, status, detail?, parentId?}` where:

- `id` — `"<taskId>:run"` for the run row, `"<taskId>:step-<index>"` for a tool row. **This is the
  correlation key. Never correlate by arrival position.**
- `kind` — declares `"plan" | "tool" | "sandbox" | "society" | "note"`. **Only `note`, `plan` and
  `sandbox` are ever produced** (hosted Future AGI runtime: its four `kind:`
  literals, the only ones in the file, were read when this was written). Every tool call —
  `file_list`, `web_search`, `delegate_to_society` — arrives as
  `kind: "sandbox"`. `"tool"` and `"society"` are declared and dead.
- `status` — `"start" | "ok" | "error"`. `"start"` is **conditional**; see §7.2.
- `detail` — present on terminal rows only: `{exitCode, durationMs, outputTail?, resultMeta?,
  failureReason?}`.
- `parentId` — **declared and never set by any emitter.** SSE activity is a flat list; there is no
  parent/child nesting available today.

Resume: `Last-Event-ID` header (preferred) or `?after=` query
(hosted Future AGI runtime). Only frames that carry a durable `id`
participate. On S1, **57 of 144 frames were durable** and 87 were ephemeral — a client that
reconnects loses every `message_delta` and `activity_output` emitted before the cursor.

### 2.3 Lane 3 — durable task events

16 declared `TaskEventType` values (`packages/core/src/harness-os/managed/types.ts:990-1007`); the
runs below predate the 16th, `member_finding`. This lane is the authority for "what happened"; the SSE
lane is derived from it.

Measured:

- **C1**, root task `task_6ce32455-…`: **11 events, 7 types** — `submitted` · `started` ·
  `model_attempt_admitted` · `model_usage_recorded` · `step_started` · `step_completed` ·
  `completed`. Final status `completed`.
- **S1**: **3 events** — `submitted` · `started` · `failed`, spanning 24.6 s, with
  `reason: "unverified criterion receipt sha256:…: successful tool output did not directly establish
  every quoted criterion"`. **This is a society *child* task, not the root** — see the warning below.

Union across the two runs: 8 of the 15 types that existed then. Not observed: `model_spend_reserved`,
`model_spend_settled`, `awaiting_approval`, `approved`, `approval_consumed`, `denied`, `canceled`.
(All 15 were observed firing during an earlier audit; these seven were not exercised by these two
prompts.)

> **`listTasks()` includes society child tasks, and the last entry is not the root.** The S1 probe
> took `tasks[tasks.length - 1]` and got a member's record — which is why the row above reports a
> 24.6 s `failed` child for an 81 s run whose root drive the observation lane shows finishing
> normally. Root task ids are UUID-shaped (`task_6ce32455-e5b4-4815-…`); the child the probe caught
> was `task_50b3b965ea0d038d58cde026c5d6794a…`, a 64-hex-character derived id. **Select the root task
> by id — the one the conversation reports — never by list position.** This bit the author of this
> document; it is written down so it does not bite a host.

Payloads carried: `stepStarted: {index, command[]}`, `stepResult: {index, status, exitCode,
durationMs, command[], outputTail?, resultMeta?, failureReason?}`, `modelUsage`, `spendDelta`,
`reason`, `status` (the task status **after** applying the event), `seq` (per-task, starts at 0,
increases by exactly 1).

Read it with `daemon.managedAgents.getTaskEvents(taskId)`.

### 2.4 The `onModelStreamEvent` callback — the only lane carrying text

10 `ModelStreamEventKind` values: `model.stream.started`, `.raw`, `.delta`, `.reasoning`,
`.tool_call`, `.handoff`, `.learning_signal`, `.completed`, `.retracted`, `.failed`.

This is a **callback on the runtime run options**, not a subscribable stream, and it is the only
place assistant text exists. `model.stream.delta.content` on the *trace* is already summarised to
`{type:"text", length}` before any sink sees it (`packages/core/src/streaming.ts:286`,
`packages/core/src/streaming.ts:377-383`) and then
redacted to `"[redacted]"`. **The observation lane structurally cannot carry answer text and never
will.** Do not widen `redactActivityPayload` to "fix" this; there is exactly one redactor, and a
second, laxer one is how a previous pane leaked model-facing instructions to users.

Deltas are delivered **live and provisional** while the adversarial verifier is enabled; a refuted
turn emits `model.stream.retracted` (carrying `metadata: {turn, reason, verdict}` and **no text**),
and a consumer that honours it must **drop the draft** rather than append the repair to it.

---

## 3. How to subscribe

### 3.1 From core — the one wiring point

`AgentLoopExecutorOptions.observations`
(`packages/core/src/harness-os/managed/agent-loop/executor.ts:383`). Absent ⇒ the seam is off and the
run is byte-identical to one that never had it. `createAgentLoopExecutor` is exported from
`@omega/core/harness-os-managed-agents`. The wiring, as a core unit test runs it (the `observations`
line is the whole of it):

<!-- include: packages/core/src/harness-os/managed/agent-loop/observations.test.ts#L83-L91 -->
```ts
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: answeringProvider,
      buildTools: () => [],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });
    const ctx = await agentGoalContext();

    const outcome = await executor.executeTask(ctx);
```

That test and `observation-spine.test.ts` beside it run in the core test suite with a scripted
provider, no daemon and no key, and assert the envelope, dense `seq` and per-call closure.

**Run K1** used the same wiring with `toolConcurrency: 2` and a scripted provider issuing two
concurrent `fixture_read` calls. Its script, `core-subscribe.mjs`, was never committed (§9). Recorded
output:

```text
{
  "outcome": "completed",
  "observations": 13,
  "kinds": ["memory.recalled","run.started","agent.contract.evaluated","run.checkpointed",
            "model.requested","model.responded","tool.started","tool.finished","run.finished"],
  "classes": { "show": 11, "internal": 2 },
  "seqIsDense": true,
  "toolCards": [
    { "callId": "call-alpha", "target": "{\"path\":\"notes/alpha.txt\"}", "closedBy": "tool.finished", "durationMs": 7 },
    { "callId": "call-beta",  "target": "{\"path\":\"notes/beta.txt\"}",  "closedBy": "tool.finished", "durationMs": 8 }
  ],
  "textCharsPresent": 0
}
```

Two concurrent calls of the **same** tool, each independently closable by `callId`. Correlating those
by arrival order is wrong the moment two lanes interleave, which is the normal case.

Optional knobs on `observations`: `maxEventsPerDrive` (default 2 000), `maxBulkEventsPerDrive`
(default 500), `maxDataBytes` (default 4 096), `dispatch: "inline" | "deferred"` (default `inline`),
`maxQueued` (default 1 000), `kinds` (allowlist; absent ⇒ every kind). The defaults are at
`packages/core/src/harness-os/managed/agent-loop/observations.ts:56-72`.

### 3.2 From the daemon — in-process (hosted runtime)

`daemon.managedObservations` is the hosted Future AGI OS daemon's handle; nothing in this repository provides
it. As executed on the hosted Future AGI runtime rig:

```text
const detach = daemon.managedObservations.subscribe((observation) => {
  if (observation.narration === "show") render(observation);
});
// … later
detach();
```

Also available on the same handle: `list({ taskId?, agentId?, kind?, limit? })` over a bounded
in-memory ring (5 000), and the counters `recorded`, `writeFailures`, `listenerDrops`.

**Executed on C1 and S1.** Measured: 89 (C1) / 706 (S1) observations delivered, `listenerDrops: 0`,
live sequence identical to the durable file, and **never delivered on the emitting stack** — `record`
returns before any listener runs (hosted Future AGI runtime).

Durable mirror of the same stream: `<stateRoot>/managed/observations.jsonl`, NDJSON, rotating to
`.1` at 32 MiB with exactly one previous generation kept.

### 3.3 From the daemon — over SSE (hosted runtime)

The route is served by the hosted Future AGI daemon. As executed on the hosted Future AGI runtime rig:

```text
const response = await fetch(`${baseUrl}/workspace/conversations/${id}/events`, {
  headers: { authorization: `Bearer ${apiKey}`, accept: "text/event-stream" }
});
const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let boundary;
  while ((boundary = buffer.indexOf("\n\n")) >= 0) {
    const raw = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    const idLine = raw.split("\n").find((l) => l.startsWith("id:"));      // durable frames only
    const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
    if (dataLine === undefined) continue;
    const event = JSON.parse(dataLine.slice(5).trim());
    handle(event, idLine === undefined ? null : Number(idLine.slice(3).trim()));
    if (event.type === "done") return;
  }
}
```

**Executed as run S1** — 144 frames, 8 distinct types, terminated on `done`.

To resume: send `Last-Event-ID: <lastDurableId>`. Ephemeral frames have no `id` and are not replayed.

### 3.4 From the SDK

Omega's public packages have no client for this stream: read it with the raw-SSE consumer in §3.3.
Runs C1, V1 and V2 used an internal client that yields the same frames typed, with an `id` only on
durable frames. Access to the Future AGI platform will be available in the Future AGI SDK:
`pip install futureagi` or `npm i @future-agi/sdk`.

Against the hosted Future AGI daemon, a consumer on that client that wrote `message_delta` text as it arrived
and stopped on `done` was **executed as run C1** — 17 frames, 13 with a durable `id`, 4 ephemeral
(`message_delta` ×3, `activity_output` ×1). The client does **not** reconnect on its own.

### 3.5 What you cannot subscribe to

- **There is no HTTP route for the observation lane.** `managedObservations` is in-process only. A
  separate service cannot read it except by tailing `observations.jsonl`.
- **`mountFleetOtelMetrics` is exported and tested but called by nothing** (hosted Future AGI runtime). There is no
  metrics export path wired in the daemon.

---

## 4. Guarantees and limits

### 4.1 Ordering

**Observation lane.** `seq` is per-drive, dense from 0, stamped **synchronously** at the emission
point, so `(taskId, seq)` is the causal order — **the pair, not `seq` alone.** A gap means a cap
dropped events (§4.3) — never that the reader lost one. Verified dense on K1 (`seqIsDense: true`),
dense per-`taskId` on V1 across two concurrent tasks, and identical between the live subscription and
the durable file on C1, S1 and V1.

> **Order by `seq`, never by `at`.** Measured on C1: `tool.started` (seq 35) and `tool.finished`
> (seq 36) landed 45 ms apart in the live lane but share a wall-clock millisecond in `at`. Measured
> on S1: `agent.task.delegated` and `subagent.started` for the same member both carry
> `2026-07-28T08:18:21.084Z`.

**SSE lane.** `seq` is per-conversation, monotonic and gap-free across *durable* frames. Ephemeral
frames interleave and carry no `id`.

**Across lanes there is no ordering guarantee at all.** The observation lane saw
`tool.started` at 7 720 ms and `tool.finished` at 7 765 ms on C1; the SSE lane delivered both in the
same 150 ms flush at 7 767 ms.

### 4.2 Backpressure

- **Core → host sink.** `dispatch: "inline"` (default) runs the sink on the emitting stack.
  `dispatch: "deferred"` drains a bounded FIFO on a macrotask; when the queue is full it **sheds
  bulk entries first** and counts both classes separately.
- **Daemon → listeners (hosted runtime).** Always deferred, FIFO and bounded (2 000). `record` returns before any
  listener runs — verified `deliveredOnEmittingStack: false` on both C1 and S1. On overflow the
  **oldest** pending observation is dropped and `listenerDrops` counts it. The durable file is
  unaffected.
- **A throwing sink or listener cannot fail a drive.** Every entry point swallows. Verified by
  construction (`packages/core/src/harness-os/managed/agent-loop/observations.ts:250-256`; hosted Future AGI runtime), not by these runs.

### 4.3 Caps, and what a drop looks like

| Cap | Default | Applies to |
|---|---|---|
| `maxEventsPerDrive` | 2 000 | semantic (non-bulk) kinds |
| `maxBulkEventsPerDrive` | 500 | `model.stream.raw`, `.delta`, `.reasoning` |
| `maxDataBytes` | 4 096 | one event's serialized `data` |
| `maxQueued` | 1 000 | the deferred queue |
| listener queue | 2 000 | daemon live fan-out (hosted runtime) |
| observations.jsonl | 32 MiB | rotates to `.1`, one generation kept (hosted Future AGI daemon) |

The two event budgets are **separate on purpose**. Before the split, one society delegation spent
1 953 of a shared 2 000-event budget on token frames and evicted 695 semantic events — exactly the
tool cards and member lifecycles a narrator renders. Measured on **S1** after the split (the
recorded overflow report):

```text
{ "protocol": "omega-managed-observation-overflow/v1",
  "maxEventsPerDrive": 2000, "maxBulkEventsPerDrive": 500,
  "droppedSemantic": 0, "droppedBulk": 1866, "droppedQueued": 0, "dropped": 1866 }
```

1 866 token frames dropped, **zero semantic events lost**.

Drops are reported as **`runtime.budget_warning`** (class `show-degraded`) with `dropped` on the
envelope. It is deliberately *not* `run.finished`: the original seam reported overflow under that
kind, which tells a narrating surface the run ENDED the moment a cap bit — a fabricated terminal
state.

The byte cap keeps the shape legible when the body cannot be: scalars and short strings survive,
large values are listed in `omittedKeys`, and `truncated: true` appears on the envelope. Measured on
S1 — 4 of 706 observations truncated, all `agent.contract.evaluated`, e.g.
`{"omittedBytes": 23311, "omittedKeys": ["contract"]}`.

### 4.4 Redaction — what is stripped, and why

One redactor: `redactActivityPayload`
(`packages/core/src/harness-os/managed/agent-loop/activity.ts:132`), the same one the durable step
feed uses. Redaction runs **before** the byte cap and masks the fields and patterns its rules recognize. Unrecognized credentials can remain.

What it does, verified on live payloads:

- **Drops `callId` entirely** (`packages/core/src/harness-os/managed/agent-loop/activity.ts:139`). This is why `callId` is lifted into the
  **envelope** — without that, three concurrent `web_search` calls produce three indistinguishable
  starts.
- **Replaces any `content` key** with `"[redacted]"` — seen on `model.stream.delta.content` and
  `model.stream.completed.response.content`.
- **Replaces `source`** — seen on `model.stream.delta.metadata.source` and
  `run.checkpointed.contextVersion.source`.
- Treats any `*code` key as a source-code payload and replaces it. (`observationErrorChain`
  therefore reports an error's `code` under the field name `errorKind`, so it survives.)
- Applies a secret/PII scan and URL reduction to every string.

### 4.5 What will never be emitted

- **Assistant text on the observation lane.** By design, permanently. §2.4.
- **Model-facing prompt text for a nested member.** A member's `instructions` and `input` are
  structurally absent from `nested-observation.ts` — not truncated, not summarised. What travels is
  identity, lane coordinates and runtime-measured outcome. Verified on V1: no nested-run observation
  carried either field.
  **One exception, and it is not from that module.** The *host-emitted refusal* observation (§5.5)
  carries `objective` — the member goal verbatim. Measured on V1:
  `"objective": "Create and update a summary of cache invalidation strategies."` That text is
  model-authored delegation goal, not system instructions, and it is the only thing that makes a
  refusal explicable. Treat it as user-visible; do not assume the same of any other lane.
- **Tool arguments in the model stream.** `model.stream.tool_call` carries `argumentKeys`, never
  values.
- **Raw provider frames as content.** `model.stream.raw.raw` is already `{type, keys}` upstream, and
  the kind is classed `sensitive` regardless.
- **A `sensitive` payload rendered to a user.** `tool.preaction.authorized` /
  `tool.syscall.authorized` carry argument hashes and policy internals. A **denial** may be narrated
  as a refusal; its payload may not.

---

## 5. Multi-agent / society

A society delegation is **one tool call on the root drive plus N nested runs underneath it**. On S1:
3 members, dispatched **concurrently** (`concurrentRuns` 1 → 2 → 3 within 19 ms, `queuedMs: 0` for
all three), running 24.5 s / 35.9 s / 43.5 s and finishing out of order.

### 5.1 The lifecycle events

Per member, in `seq` order:

```
agent.task.delegated   status:"queued"     ← the member EXISTS. It is not running.
subagent.started       status:"running"    ← + queuedMs, concurrentRuns
   … the member's own run.started / model.requested / tool.started / … …
subagent.finished      status:"finished"   ← + durationMs, contentChars, toolResultCount
```

`queued` ≠ `started` is load-bearing: drawing a queued member as working is a fabricated progress
line, and under serial fan-out it would be wrong for tens of seconds.

### 5.2 Attribution — the part that is not obvious

**Every observation belonging to one delegation carries the ROOT `taskId`.** Measured on S1: 706
observations, **one** distinct `taskId`, **one** distinct `agentId`. Filtering `list({ taskId })` by
a member's durable task id returns nothing.

> **The subscription and the file are daemon-wide, not task-wide.** V1 was the same daemon serving a
> delegation *and* a second conversation; its `observations.jsonl` held 762 observations across
> **two** `taskId`s (680 + 82), interleaved. `seq` is per-drive, so two live tasks produce two
> independent counters in one stream. **Partition by `taskId` first, then order by `seq`.** A
> consumer that sorts the raw stream by `seq` will interleave unrelated runs. (This is the one claim
> the verification pass falsified: the doc originally asserted the stream carries a single `taskId`,
> which is true of one delegation and false of the subscription.)

The discriminator is **`runId`**. S1 had 5 distinct `runId` values:

| `runId` | Events | What |
|---|---|---|
| `task_af5cc751-…` (equal to `taskId`) | 11 | **host-emitted** observations — `memory.recalled`, `agent.task.delegated`, `subagent.*`, `runtime.budget_warning` |
| `run_bcb78b68-…` | 300 | the root drive |
| `run_c5468a7e-…` | 175 | member `sliding-window-log` |
| `run_ec4453f0-…` | 123 | member `token-bucket` |
| `run_10e49b8c-…` | 97 | member `leaky-bucket` |

`runId === traceId === taskId` marks a host-emitted observation
(`packages/core/src/harness-os/managed/agent-loop/observations.ts:333`). Anything
else is a runtime trace event from a specific drive.

### 5.3 Following N members at once — the verified recipe

Executed against S1's recorded stream on the hosted Future AGI runtime rig; nothing in this repository runs it:

```text
const members = new Map();       // memberSessionId -> row
const runToMember = new Map();   // runId -> row

for (const o of stream) {
  // 1. a member appears
  if (o.kind === "subagent.started") {
    const key = `${o.taskId}:nested:${o.data.nestedSessionId}`;
    members.set(key, { subtask: o.data.societySubtaskId, role: o.data.societyMemberRole, tools: [] });
  }
  // 2. bind its runId the first time its own run announces itself
  if (o.kind === "run.started" && members.has(o.data.sessionId)) {
    runToMember.set(o.runId, members.get(o.data.sessionId));
  }
  // 3. everything else attributes by runId
  const member = runToMember.get(o.runId);
  if (member !== undefined && o.kind === "tool.started") member.tools.push(o.data.name);
}
```

The join is exact: a member's own `run.started` carries
`data.sessionId === "<rootTaskId>:nested:<nestedSessionId>"`, and `nestedSessionId` is exactly the
value `subagent.started` reported.

**Executed against S1's durable stream.** Result: 3 members from `subagent.started`, **3 bound to a
`runId`**, 123 / 97 / 175 observations attributed, and per-member tool calls resolved as
`token-bucket: [file_list, file_list, grep, library_search]`, `leaky-bucket: [library_search, grep]`,
`sliding-window-log: [library_search]` — 7 in total, matching exactly the 7 `tool.started`
observations that had no `target`.

> **Do not key member rows on `societyMemberId`, `nestedAgentId` or `nestedName`.** On S1 all three
> members shared `societyMemberId: "candidate-0-explore"`, `nestedAgentId:
> "candidate-0-explore-explore"` and `nestedName: "Society explore member candidate-0-explore"`. The
> only unique per-member values were `nestedSessionId` and `societySubtaskId`.

### 5.4 `target` is present on root tool calls and absent on member tool calls

Measured on S1: 11 `tool.started`, **4 with a `target`** (the root's `delegate_to_society` and its 3
later `web_search` calls), **7 without** (every tool a member called). Targets are registered from
the root runtime's `onToolPlan` hook
(`packages/core/src/harness-os/managed/agent-loop/executor.ts:2422-2429`); a nested member run is a separate
runtime instance and never reaches it. Absent means unknown — render it as unknown, never guess.

### 5.5 Member verification, and how failure appears

Two different `subagent.failed` shapes exist and they mean different things:

1. **Refused before dispatch** — `{status:"refused", reason:"mutation_requires_root",
   nestedRuntimeInvoked: false, objective}`, host-emitted, `runId === taskId`. No nested run ever
   existed, so there is no `subagent.started` to close and no member drive to attribute. Managed
   society children are read-only sidecars; a member goal that reads as an *instruction to mutate* is
   refused up front (hosted Future AGI runtime).

   **Reproduced deliberately on V1, and again on V2.** Of three lanes, two dispatched and one was
   refused — on both runs the *same* lane, goal `"Create and update a summary of cache invalidation
   strategies."` → `create`
   at clause start matches the read-only-role imperative gate. The gate is regex-based and bites on
   ordinary prose: on an earlier run of the same rig all three lanes were refused because their goals
   contained the phrase **"write cost"** after a comma. S1 avoided it only because its prompt
   explicitly constrained member-goal phrasing.

   A surface must render this as *refused*, distinctly from *failed*: nothing ran, nothing was spent,
   and the fix is to rephrase the goal.
2. **Failed after dispatch** — `{status:"failed", durationMs, chain:[…]}` from
   `nested-observation.ts`, with `subagent.cancelled` used instead when the abort was deliberate.
   `subagent.timed_out` is **never** emitted by this layer, because this layer cannot observe a
   timeout and inventing one would be a fabricated cause.

**Criterion verification runs on a separate durable lane, and it disagrees with the observation
lane.** Measured on S1, for the same member: the observation lane reported all three members
`subagent.finished` with `status: "finished"` (durations 24 552 / 35 893 / 43 465 ms), while the
durable child task record the probe captured ended `failed` after 24.6 s with
`reason: "unverified criterion receipt sha256:f3444bc8…: successful tool output did not directly
establish every quoted criterion"`.

Both are true at their own altitude: the nested run *ran to completion*; its criterion receipt *did
not verify*. `subagent.finished` means the member's drive ended, **not** that its work was accepted.

> **Scope of this measurement.** The S1 probe stored only one task record (the last in
> `listTasks()`, §2.3), so the *counts* of child records and the root's own final status were not
> captured for that run and are not claimed here. What is measured is the disagreement itself, on one
> member, in both lanes.

**Do not assume 1:1 between member runs and durable task rows,** and do not read either lane's status
as the other's.

### 5.6 What the SSE lane shows during a delegation — the honest answer

Almost nothing about members. Measured on S1:

- **No frame of any type mentions a member.** No `parentId`, no `kind: "society"`, no member id.
- The 3 members' 7 tool calls are committed as **root-task steps 0–6** and surface as flat root
  `activity` rows in completion order. They are indistinguishable from tools the root called itself.
- **`delegate_to_society` opens no card.** Its `activity` frame arrived once, at 52 175 ms, with
  `status: "error"` — 43.5 s after the delegation started.
- Only 4 of 16 activity frames carried `status: "start"`, and 3 of those 4 were the root's own
  `web_search` calls late in the run.

If you are building a society UI today, you must read the observation lane. The SSE lane cannot
express it.

---

## 6. Worked examples

### 6.1 Run C1 — one chat turn, one tool call

Prompt: *"List the files in the working directory and tell me how many there are."*
11 550 ms wall clock, task `completed`, 89 observations across 23 kinds
(`show` 24 / `internal` 19 / `sensitive` 46), 0 drops.

**Observation lane** (bulk stream frames omitted; `ms` from task creation):

```
seq   ms   class      kind
  0   109  show       memory.recalled            durationMs: 2
  1   109  show       run.started
  2   109  internal   agent.contract.evaluated   truncated, omittedBytes 23311
  3   109  internal   run.checkpointed
  4   109  internal   context.assembled          turn 0
  7   109  show       model.requested            turn 0, toolCount 34, 58 382 request chars
  8   109  internal   model.stream.started       turn 0
                      … 22 × model.stream.raw …
 31  7676  internal   model.stream.tool_call     file_list  call_sFteRW…
 33  7676  show       model.responded            turn 0, hasToolCalls
 34  7700  sensitive  tool.syscall.authorized    decision "allow"
 35  7720  show       tool.started               callId call_sFteRW…, target {"maxEntries":500,"offset":0,"path":"."}
 36  7765  show       tool.finished              same callId, ok true, durationMs 28
 44  9366  show       model.requested            turn 1
                      … 38 × model.stream.raw / delta …
 85 10896  show       model.responded            turn 1
 86 10896  internal   model.adversarial_verify.accepted   status "abstained"
 88 10896  show       run.finished               toolResults 1
```

**SSE lane**, same run, 17 frames:

```
   ms   id   type
   38    1   status            active
   38    2   activity          start   <taskId>:run      "Run started"
 7767    3   cost                      tokens 5598
 7767    4   activity          start   <taskId>:step-0   file_list {...}
 7767   eph  activity_output           stdout, 57 chars
 7767    5   activity          ok      <taskId>:step-0   detail {exitCode, durationMs, outputTail}
 7767    6   memory_write
 7767    7   cost
 9425    8   cost                      tokens 6705
10488   eph  message_delta             5 chars      ← first answer text
10639   eph  message_delta             40 chars
10789   eph  message_delta             13 chars
10946    9   cost                      tokens 12379
10946   10   message_complete
10946   11   activity          ok      <taskId>:run      "Run finished"
10947   12   status            done
10947   13   done
```

Longest user-visible silence: **7 729 ms**, between the run-started card at 38 ms and the first
`cost` tick at 7 767 ms. That gap is the first model call, and nothing narrates it (§7.3).

Note that `step-0` `start` and `ok` arrived in the **same 150 ms flush** — the tool took 28 ms. The
start card is real, but a UI must not assume it will ever be visible on its own.

### 6.2 Run S1 — one society delegation, 3 concurrent members

Prompt: a three-way comparison with an explicit instruction to delegate one topic per member.
The root drive's `run.finished` landed at **80 311 ms**; the probe closed at 81 054 ms. 706
observations across 27 kinds (`show` 125 / `internal` 128 / `sensitive` 452 / `show-degraded` 1).
1 866 bulk drops, **0 semantic drops**. 144 SSE frames. The SSE lane reached `status: done`.

*(The root task's own final `TaskEventType` was not captured on this run — the probe recorded a child
task instead, §2.3. The timings below come from the observation and SSE lanes, which were.)*

```
seq     ms   kind                    detail
  0     93   memory.recalled         durationMs 5
  1     93   run.started             ROOT drive
  7     93   model.requested         turn 0
258   8489   model.stream.tool_call  delegate_to_society  call_r3W8Gp…
262   8561   tool.started            delegate_to_society + target
263   8566   agent.task.delegated    token-bucket        queued
264   8566   subagent.started        token-bucket        running, concurrentRuns 1
265   8569   agent.task.delegated    leaky-bucket        queued
266   8569   subagent.started        leaky-bucket        running, concurrentRuns 2
267   8583   run.started             ← member drive #1 (its own runId)
275   8585   agent.task.delegated    sliding-window-log  queued
276   8585   subagent.started        sliding-window-log  running, concurrentRuns 3
277   8601   run.started             ← member drive #2
285   8617   run.started             ← member drive #3
319  10896   tool.started            file_list      (a member's, no target)
359  15934   tool.started            library_search (a member's, no target)
…
618  33132   run.finished            ← a member drive ends
619  33166   subagent.finished       sliding-window-log  durationMs 24552, contentChars 308, toolResultCount 1
644  44459   run.finished
645  44477   subagent.finished       leaky-bucket        durationMs 35893, contentChars 411, toolResultCount 2
665  52022   run.finished
666  52050   subagent.finished       token-bucket        durationMs 43465, contentChars 326, toolResultCount 4
667  52111   tool.finished           delegate_to_society  ok TRUE, durationMs 43574
683  59474   tool.started            web_search  ← root drive; 685 and 687 follow within 34 ms,
685  59494   tool.started            web_search     three concurrent calls, all targeted, all
687  59508   tool.started            web_search     independently closable by callId
…
704  80311   run.finished            ROOT drive
705  80311   runtime.budget_warning  droppedBulk 1866, droppedSemantic 0
```

**On SSE the same 80 seconds looked like this** (16 activity frames — `start` ×4, `ok` ×11,
`error` ×1):

```
    29   start  run       "Run started"
 10936   ok     step-0    file_list …            ← a member's call. No start. No member id.
 16087   ok     step-1    library_search …       ← a member's call
 18548   ok     step-2    library_search …
 20401   ok     step-3    file_list …
 26923   ok     step-4    grep …
 35681   ok     step-5    grep …
 46761   ok     step-6    library_search …
 52175   error  step-7    delegate_to_society …  ← the 43.5 s delegation, reported once, at the end
 59590   start  step-8/9/10  web_search × 3      ← root's own calls DO open cards
 60796   ok     step-8/9/10
 64878   …      first message_delta              ← first answer text, 64.9 s in
 80447   ok     run       "Run finished"
```

First answer text at **64 878 ms**; longest gap between user-visible frames **8 796 ms**.

**The `ok`/`error` disagreement is real and must be understood.** For the *same* call:

| Lane | Says |
|---|---|
| observation `tool.finished` | `ok: true`, `durationMs: 43574` |
| durable step 7 | `status: "failed"`, `failureReason: "delegate_to_society did not report a successful execution"` |
| SSE `activity` | `status: "error"` |

`tool.finished.data.ok` means **the tool function returned without throwing**. It does not mean the
work succeeded. A narrating surface must derive success from the durable step result, never from
`ok`.

---

## 7. Honest limits — what a host must not assume

### 7.1 `textChars` is declared and never populated

`ManagedRuntimeObservation.textChars` is documented as the honest live indicator ("streaming, 240
characters") for a lane that cannot carry text. **It was present on 0 of 2 313 observations across
C1, S1, V1 and V2**, including all 74 `model.stream.delta` events on C1+S1 — the exact kind it exists
for.

Cause: the runtime summarises `content` to `{type: "text", length: N}` before the trace sink sees it
(`packages/core/src/streaming.ts:377-383`), and `readTextChars`
(`packages/core/src/harness-os/managed/agent-loop/observations.ts:441-453`) only
reads a string or an array of parts. Neither matches, so it returns `undefined`.

**Do not build a character counter on this field.** It is a real gap, not a configuration.

The field is filled when `content` arrives as a plain string or an array of text parts, which is what
a core unit test emits directly
(`packages/core/src/harness-os/managed/agent-loop/observation-spine.test.ts:216-230`). Deltas that come
from the runtime's trace arrive already summarised to `{type: "text", length}`, so for them it stays
empty. That reading of the code is from 2026-09-24; the zero count above is from the hosted-runtime runs.

### 7.2 The tool-card `start` is conditional on SSE

A turn containing a nested-runtime tool suppresses `step_started` for **every** call in that turn.
Measured on S1: durable `step_started` events exist only for steps 8, 9 and 10 — the root's
`web_search` calls, in a turn with no nested tool. Steps 0–7 committed with no start at all, so
their SSE `activity` frames arrived only as `ok`/`error`, up to 43 s after the work began.

The observation lane does **not** have this problem: `tool.started` fired for all 11 calls on S1,
including `delegate_to_society` at 8 561 ms — 43.5 s before its result.

### 7.3 The first model call narrates nothing

The largest remaining silence on both runs is the window before the first token: **7 729 ms on C1**,
ended only by a `cost` tick. The observation lane does emit `model.requested` at 109 ms — but no SSE
frame is derived from it, so a browser sees nothing. An honest phase projection already exists
(`RunPhaseProjection` in the hosted Future AGI runtime); it is simply never
pushed as a frame.

### 7.4 Declared-but-dead fields and values

| Thing | Declared in | Reality |
|---|---|---|
| `ActivityStep.parentId` | hosted Future AGI runtime `workspace/types.ts` | never set by any emitter — SSE activity is flat |
| `ActivityStep.kind: "tool"` | hosted Future AGI runtime `workspace/types.ts` | never produced; every tool is `"sandbox"` |
| `ActivityStep.kind: "society"` | hosted Future AGI runtime `workspace/types.ts` | never produced |
| `ManagedRuntimeObservation.textChars` | `packages/core/src/harness-os/managed/agent-loop/observations.ts:143` | never populated (§7.1) |
| `mountFleetOtelMetrics` | hosted Future AGI runtime `os-daemon/fleet-alerts.ts` | exported, tested, called by nothing |

(The `mode: "society"` row that used to close this table — "has no execution branch", measured on V2
as HTTP 400 `society_unavailable` — was removed 2026-08-07: it is no longer dead. See §7.5 #13.)

### 7.5 What a host must not assume

1. **Do not assume an event will arrive.** 17 `show`-class kinds did not fire on any of the three
   live runs (§2.1.2). Build states that degrade to "unknown", not states that block.
2. **Do not correlate by arrival order.** Use `callId` (tools), `step.id` (SSE activity),
   `nestedSessionId` / `runId` (members). Concurrency is the normal case: S1 ran 3 members and 3
   `web_search` calls in parallel.
3. **Do not order by `at`.** Order by `seq`. Wall clocks tie at millisecond resolution routinely.
4. **Do not read `tool.finished.data.ok` as success** (§6.2).
5. **Do not derive status from model text.** A member that says "done!" and then fails renders as
   failed. In a society this is the most tempting wrong source available.
6. **Do not treat `taskId` as a member key, and do not treat the stream as single-task.** All 706 S1
   observations of one delegation shared one `taskId`; V1 and V2 each carried two concurrent tasks
   interleaved (680+82, 672+84). Partition by `taskId`, then order by `seq` (§5.2, §4.1).
7. **Do not expect a member's run status and its durable task row to agree, and do not pick the root
   task by list position.** `subagent.finished` and a `failed` criterion receipt described the same
   S1 member; `listTasks()` includes children and its last entry is not the root (§2.3, §5.5).
8. **Do not append `activity_output.chunk`.** It is the current tail, re-derived. Replace.
9. **Do not treat `cost` as a delta.** It is cumulative, so a dropped tick cannot corrupt the meter.
   `costUsd` was `0` on C1 and S1 — an unpriced route is not a free route.
10. **Do not assume a reconnect replays what you missed.** Only frames with a durable `id` resume;
    87 of S1's 144 frames were ephemeral.
11. **Do not hide errors, approvals or denials behind a verbosity setting.** A knob that can suppress
    them is a safety bug, not a preference.
12. **Do not widen the redactor to make narration easier.** Two lanes, one redactor (§4.4).
13. **Do not assume `mode: "society"` 400s — it executes (Team mode, shipped 2026-08-06).**
    `POST /workspace/conversations {mode:"society"}`, or one message with `messageMode:"society"`,
    runs as a governed `agent-goal` turn whose goal carries a host-authored mandate (first action
    `delegate_to_society`) through the managed society executor. What still refuses, typed and
    fail-closed before anything durable: **503** `society_unavailable` when no agent-loop executor
    is wired, **400** `society_unavailable` for an explicit Team send on a delegation-excluded
    agent, **400** `society_floor` on conversational chit-chat. `features.society` is computed
    (`society: this.agentLoop === true`), so preflight the flag rather than assuming. Society also
    still happens *inside* a normal agent run via `delegate_to_society`.

---

## 8. Verification — this document checked against itself

The snippets in §3.2, §3.3, §3.4 and §5.3 were lifted out of this file **verbatim** and executed
twice, against two fresh live daemons.

- **V1** — 22 claims, **21 PASS, 1 FAIL**. 762 observations, 146 SSE frames, 12 SDK frames,
  3 202-character answer.
- **V2** — the falsified claim rewritten to match reality, plus 8 claims added for assertions V1 had
  not covered: **29 claims, 29 PASS, 0 FAIL**. 756 observations, 108 SSE frames, 14 SDK frames,
  3 124-character answer, 64.3 s.

| Claim | V1 | V2 |
|---|---|---|
| §2.1 envelope always carries protocol/seq/kind/narration/at/taskId/agentId/workspaceId/traceId/runId | PASS | PASS |
| §2.1 `narration` is always one of the four classes | PASS | PASS |
| §2.2 `activity_output` + `message_delta` are the **only** id-less frames | PASS | PASS |
| §2.2 `ActivityStep.kind` is only `note`/`plan`/`sandbox` | PASS | PASS |
| §2.2 `ActivityStep.parentId` is never set | PASS | PASS |
| §2.2 `ActivityStep.id` is `${taskId}:run` or `${taskId}:step-N` | PASS | PASS |
| §2.2 the answer is on `Message.text`, not `.content` | PASS | PASS |
| §2.2 `cost.tokens` is cumulative (non-decreasing) | PASS | PASS |
| §2.2 `message_delta.messageId` is `<taskId>:live` | — | **PASS** |
| §3.2 `subscribe` delivers, and never on the emitting stack | PASS | PASS |
| §3.2 live lane ≡ durable file, same order | PASS | PASS |
| §3.2 `listenerDrops` is 0 on a healthy consumer | — | **PASS** |
| §3.3 the raw-SSE snippet terminates on `done` | PASS | PASS |
| §3.4 the SDK snippet yields typed frames and terminates on `done` | PASS | PASS |
| §4.1 `seq` is dense from 0 **per drive** | PASS | PASS |
| §4.3 overflow is reported as `runtime.budget_warning`, **never** as `run.finished` | — | **PASS** |
| §4.4 `callId` never appears inside `data` | PASS | PASS |
| §4.4 `model.stream.delta.content` is `[redacted]` | PASS | PASS |
| §4.5 `model.stream.tool_call` carries `argumentKeys`, never values | PASS | PASS |
| §4.5 nested-run observations carry no `instructions`/`input` | PASS | PASS |
| §4.5 the user's prompt never appears verbatim anywhere in the stream | — | **PASS** |
| §5.2 one delegation's observations all share one `taskId` | *(rewritten)* | **PASS** |
| §5.2 the stream is daemon-wide: two conversations ⇒ >1 `taskId`, each with its own `seq` from 0 | — | **PASS** |
| §5.2 host-emitted observations have `runId === traceId === taskId` | PASS | PASS |
| §5.3 every `subagent.started` binds to a `runId` via the member's own `run.started` | PASS | PASS |
| §5.4 a member's `tool.started` carries **no** `target` | — | **PASS** |
| §7.1 `textChars` present on 0 observations | PASS | PASS |
| §7.4 `createConversation` refuses `mode:"society"` | — | **PASS** |
| §7.5.2 every `tool.started` has a `callId` closed by a matching `tool.finished` | PASS | PASS |
| §5.2 *"every observation carries the root `taskId` (one distinct id)"* | **FAIL** | *removed* |

### The claim V1 falsified

The draft asserted the observation stream carries a single `taskId`. That is true **of one
delegation** and false **of the subscription**: the sink is per-daemon, so V1's file held 762
observations across two `taskId`s — 680 for the delegation, 82 for the second conversation —
interleaved, each with its own `seq` counter from 0. V2 reproduced the split independently
(672 + 84 = 756). §5.2 now states the scope explicitly and §4.1 and rule 6 in §7.5 now say
**partition by `taskId`, then order by `seq`**.

### The claim V2 falsified

§8 previously said V1 "reproduced identically … **same numbers**: 4 activity frames with
`status:"start"`, 11 `ok`, 1 `error`; 4 tool starts with a `target`, 7 without". **V2, on the same
rig with the same prompt, produced `start` 1 / `ok` 9 / `error` 1 and 1 targeted start / 8
untargeted.** Those counts track how many tools the *root* happened to call — V1's model followed up
with three `web_search` calls, V2's did not — so they are a property of the run, not of the lane.

Stating them as reproduced invariants was the same species of error this document exists to prevent:
presenting a measurement as a guarantee. What actually reproduced across V1 and V2 is the **shape**,
and only that is claimed now:

| Invariant | V1 | V2 |
|---|---|---|
| semantic events lost to the cap | 0 (1 739 bulk dropped) | 0 (1 525 bulk dropped) |
| `listenerDrops` | 0 | 0 |
| member `tool.started` carrying a `target` | 0 of 7 | 0 of 8 |
| member tool calls accounted for by §5.3's recipe | 7 of 7 | 8 of 8 |
| `delegate_to_society` activity rows with `status:"start"` | 0 | 0 |
| `activity` frames with `status:"error"` | 1 (`delegate_to_society`) | 1 (`delegate_to_society`) |
| lanes dispatched / refused (3 requested) | 2 / 1 | 2 / 1 |
| the refused lane | the `Create and update…` one, `mutation_requires_root`, `nestedRuntimeInvoked:false` | identical |
| distinct `taskId`s in one daemon's stream | 2 | 2 |

The refusal is the sharpest reproduction: both runs refused **the same lane** — the one whose goal
was worded `"Create and update a summary of cache invalidation strategies."` — with the same reason
and without ever invoking a nested runtime. §5.5's account of the imperative gate is not a one-off.

### Other corrections the verification forced

1. **Per-kind counts.** The first draft's S1 column was partly inferred. Recomputed from the durable
   files: `model.requested` 13 (not 15), `context.reviewed` 9 (not 11), `curiosity.observed` 9,
   `pressure.observed` 9, `embodiment.*` 13, `tool_skill.recalled` 13, `model.stream.started` 13,
   `model.stream.completed` 13, `model.stream.raw` 441 (not 430), `model.stream.delta` 59 (not 70).
   The C1 `model.stream.delta` figure was wrong by a different mistake — it had been copied from the
   SSE `message_delta` count (3) instead of the observation count (**15**). Two lanes counting
   "deltas" differently is exactly the confusion §1 warns about, and it caught the author.
2. **`objective` is disclosed on the refusal path.** §4.5 originally said nested-run observations
   never carry member prompt text. The *nested-runtime* observer indeed never does — but the
   host-emitted refusal carries the member goal verbatim. §4.5 and §5.5 now separate the two.
3. **`subagent.failed` was promoted from second-hand to measured.** The draft cited it from an
   earlier workflow's artifact. V1 reproduced it deliberately by phrasing one lane's goal with a
   leading imperative verb; V2 reproduced it again.
4. **Core line numbers did not resolve in this repository** at the time: the spine had not merged
   here, so `observations.ts` was the 294-line pre-spine file and `observation-kinds.ts` and
   `nested-observation.ts` were absent. *Superseded (2026-09-24): the spine has merged, and every
   core citation in this document now resolves here; see the status box at the top.*
5. **Line-number drift.** The draft's line ranges for `TaskEventType`, the `WorkspaceEvent` union and
   `mapping.ts` were each off by one or two. *Superseded (2026-09-24): core citations were re-checked
   against this repository, and hosted Future AGI runtime citations now name files only.*
6. **`mode:"society"` refusal is now measured, not read.** V2 posted it: **HTTP 400**,
   `code: "society_unavailable"`, *"Society is not a selectable conversation mode: no standalone
   society execution path exists…"*.
7. **S1's durable-task row was a child, not the root.** §2.3 claimed "S1 (root task, 47 events)" and
   §6.2 claimed the root task "`completed` after 80.3 s". Neither was in the artifact: the S1 probe
   selected `tasks[tasks.length - 1]`, which in a delegation is a **member's** task record — 3 events
   ending `failed` after 24.6 s. The root's own final `TaskEventType` was never captured on that run.
   §2.3 now reports what the artifact holds and warns about list-position selection; §6.2 now cites
   the observation lane's `run.finished` at 80 311 ms instead; §5.5 no longer claims child-record
   counts it did not measure. **Every S1 number that came from the observation and SSE lanes was
   re-checked against `cb-society.json` and matched exactly** — 706 observations, 27 kinds,
   `show` 125 / `internal` 128 / `sensitive` 452 / `show-degraded` 1, 144 SSE frames, 57 durable,
   first text 64 878 ms, longest gap 8 796 ms, 11 tool starts with 4 targeted. Only the task-event
   row was wrong.

---

## 9. Reproducing this document

The probes that produced C1, S1, V1 and V2 are **not in this repository**, and the K1 script is not
either:

- `core-subscribe.mjs` (K1) drove `packages/core/dist` with a scripted provider and needed nothing
  else, but it was never committed. Committing a keyless K1 script as a CI-run example is part of
  the re-check described at the top. Until then, the nearest reproduction of lanes 1–2 here is the pair
  of core unit tests named in §3.1, which run in the core test suite with no daemon and no key.
- `callbacks-probe.mjs`, `verify-doc.mjs` and `verify-doc2.mjs` (C1, S1, V1, V2) boot a real
  **hosted Future AGI runtime** daemon (`--backend codex --model gpt-5.6-terra --allow-unbounded-diagnostic`), sign up
  a real account, mint a real key and drive a real conversation over real HTTP. They run only where
  that private checkout exists, so they are deliberately **not** committed here: this repository does
  not carry scripts that require a private sibling. Their JSON outputs are the artifacts named in the
  run table.

The live probes recorded all four lanes with millisecond offsets from task creation and synthesized
nothing. `verify-doc2.mjs` re-ran the snippets in §3.2, §3.3, §3.4 and §5.3 **verbatim** and asserted
the 29 claims tabulated in §8.

**If you change a lane, re-run V2 and update §8.** A callback document that is not executable decays
into the thing it was written to replace — and note that §8 records two passes precisely because the
first one caught the author asserting things he had not measured.
