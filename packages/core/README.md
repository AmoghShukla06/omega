# `@omega/core`

The Omega framework: agents, tools, model providers, the runtime, workflows, evals, memory integration, governance, and managed agents, processes and sandboxes. Every other package in this repository builds on it, and `@omega/sdk` is a small facade over it.

It does not implement a hosted control plane, billing, identity, a product UI or a desktop app. Those can consume Core through its public contracts but live outside this repository; see the [open-core boundary](../../docs/OPEN-CORE-BOUNDARY.md).

## Install and import

Install `@future-agi/omega-core` from public npm with `npm install @future-agi/omega-core`; its `@future-agi/omega-memory` dependency is installed with it. In a source checkout, build the repository at its root with `pnpm install && pnpm build`. Core imports the built `@omega/memory` package, so build the whole workspace rather than core alone.

From the repository root, `@omega/core` resolves by name. Besides the package root it exports 76 subpaths (`@omega/core/workflow`, `@omega/core/harness-os-sdk`, `@omega/core/permissions` and so on), all listed in the [SDK and core exports reference](../../docs/public-docs/reference/sdk-api.md).

## Example

[Cookbook 01](../../examples/cookbook/01-first-agent/README.md), which runs without an API key, defines one tool and makes one `runAgent` call. The agent's `model` must equal the provider's `id`.

<!-- include: examples/cookbook/01-first-agent/index.mjs#L42-L55 -->
```js
// 3. The agent, run once. Its `model` must equal the provider's `id`: that is how the runtime
//    finds the provider. runAgent returns the answer plus every tool result and the token usage.
export async function runFirstAgent({ model = createModel(), question = "What's the weather in Lisbon today?" } = {}) {
  return runAgent(
    {
      name: "Weather helper",
      instructions: "Answer weather questions. Call get_weather before you answer, then reply in one sentence.",
      model: model.id,
      tools: [getWeather]
    },
    question,
    { providers: [model] }
  );
}
```

For a bounded task that needs a complete answer, use `runtime.run(spec, input, { continueOnOutputTruncation: true })`.
If the provider hits its output limit without a tool call, the runtime asks it to continue. An ordinary retry keeps its tools. After an answer-only attempt hits the cap, an in-budget retry uses an explicit user re-ask marked `runtimeContinuation: "output_truncation"` and suppresses reasoning so the remaining output allowance can go to the answer. Each reply counts toward `maxTurns`. If the last ordinary reply contains only reasoning, finalization requests an answer with reasoning off. A cap on the last available finalization raises `OmegaFinalResponseRequiredError` with reason `output_truncated`.

Partial text passes through configured output checks before checkpointing or replay. The returned and durable `guardrails` report lists interventions in execution order. Only checks on capped drafts carry `draftDisposition`. When a check blocks a draft, `action: "redacted"` and `draftDisposition: "discarded"` mean the whole draft was withheld, not that the final answer was refused. `maxModelCalls` still limits dispatches: a finish-mode call limit never promotes the incomplete draft to the final answer. Without this option, callers can still receive partial text marked with `outputTruncation`; the option does not raise any budget or apply to unbounded runs.

## Interrupted model streams

`createRetryingModelProvider` can resend a stream once if a transient failure interrupts reasoning before any answer text or tool call starts. The caller keeps the first attempt’s reasoning; the replacement skips its leading reasoning and streams the answer normally. Both attempts may be billed. The resend uses the remaining retry count and wait budget, not a new allowance. See [retrying failed model calls](../../docs/public-docs/how-to/models/retry-failed-model-calls.md#limits).

To cap streamed attempts, apply [`withCallBudget`](../../docs/public-docs/reference/core/testing.md#withcallbudget) to the physical provider **before** adding the retry wrapper. The reverse order is rejected because the cap would not see a replacement attempt. `liveOrScripted({ stream: true, … })` and the built-in live matrix entries' `createModel({ stream: true })` apply the cap in this order. With `maxCalls: 2`, a stream interrupted after reasoning can use the second call for its answer; a third call is refused.

## Reuse an MCP server's tool list

Set `cacheToolsList: true` when constructing `McpStdioClient` or `McpHttpClient` to share one complete discovery across calls and agent sessions that use that client. For example, `new McpHttpClient({ url, cacheToolsList: true })` fetches the list on the first `listTools()` call. Call `client.invalidateToolsList()` before listing again to force a refresh. The default is to discover on every call. See [MCP options](../../docs/public-docs/integrations/tools/mcp-options.md) for notification and connection lifetimes.

## Answer-time memory selection

An agent's memory selector defaults to a 256-output-token cap, including on `deepseek/api/deepseek-chat` and `zai/api/glm-5.3-flash` without a catalog entry. Routes identified as reasoning routes, requests that ask for thinking, and routes with an unpinned effort floor (such as OpenRouter `none`) keep the generic 2,048-token ceiling. Two exact routes use a pinned thinking-off control and qualify for the cap regardless of the reasoning checks: `anthropic/api/claude-sonnet-4-6` (Messages) and `google/vertex/gemini-2.5-flash` (Vertex Gemini). Only `gemini-2.5-flash` and `gemini-2.5-flash-lite` get the Gemini thinking-off floor; Gemini 2.5 Pro and 3.x keep their default thinking. A capped reply that hits the output limit can retry once at the generic ceiling if the route permits a retry. The selector owns its reasoning effort and thinking budget after `beforeModel`; a hook may lower the output ceiling. These limits apply to the selector, not the answer request.

A wrapper that hides general capabilities can spread `memorySelectionProviderDeclaration(inner, true)` into its provider object to preserve the route and its selector-only effort claim. The route identity is forwarded as other core wrappers forward it, including a getter-backed route; only an own-data route carries the selector claim. Pass `false` if the wrapper can override explicit request effort; the selector will keep generic headroom. See [memory retrieval options](../../docs/public-docs/memory/retrieval-options.md) for the selection deadline and fallback behavior.

## Recall to a token budget

For example, `memory: { enabled: true, scopes: ["session"], contextBudget: 2400, budgetFirstRecall: true }` requests up to 40 ranked candidates instead of the default eight. The flag and finite budget must be own data properties. The assembly flag takes precedence over the memory policy flag, then the nested retrieval flag; explicit `false` disables the feature. A dynamic or inherited budget does not activate it.

The search limit is the larger of the existing limit and `min(200, floor(budget / 60))`. When that limit reaches the run-bound selector’s pool size, the selector can promote rows from its pool (100 rows by default) without narrowing the search. The remaining eligible rows follow in their original rank order up to the widened limit; they are not marked as model picks. Static and custom recall keep the ordinary widened search. Set an explicit assembly `maxEntries` to cap the reader without shrinking the search.

Packing stops before the first record or whole dialogue group that would exceed the rendered budget, including mandatory evidence-answer instructions. Shared blocks are never evicted, even if they alone exceed the budget. Budget-first packing snapshots plain record data. The legacy renderer stops at an accessor-backed record; evidence mode rejects a non-data result set rather than risk splitting a dialogue group. Neither evaluates the record getter. Mandatory blocks that cannot be safely captured are rejected.

## Chat Completions sampling controls

A direct provider request or a provider wrapper can set `ModelRequest.topP`, `seed`, `stop`, `frequencyPenalty`, and `presencePenalty`. These are request fields, not agent-spec options. Both penalties must be finite numbers in the inclusive range `[-2, 2]`; zero is sent explicitly. For example, call `provider.generate({ ...request, frequencyPenalty: 0.5, presencePenalty: 0 })` on a Chat Completions provider to adjust repetition penalties for that call. Streaming accepts the same fields.

Omitting a penalty, or setting its own property to `undefined`, leaves the request body unchanged. Inherited values are ignored, and invalid own values throw a field-naming `TypeError` before dispatch. The Responses provider does not send or validate these Chat Completions-only penalties. Deterministic wire coverage is in [`src/chat-completions-sampling.test.ts`](src/chat-completions-sampling.test.ts).

## Anthropic prompt caching

`AnthropicMessagesProvider` caches by default from the first request containing an assistant turn. It marks the last system block, last tool and last cacheable message block; a single-request conversation writes no cache. Set `promptCaching: true` on the provider to mark even the first request, or `promptCaching: false` to disable its default. An `AgentSpec` can opt out with `promptCaching: false`, which suppresses all markers for that agent. Explicit `request.promptCache.breakpoints` still replace the provider default (including a disabled default); `[]` disables markers.

```ts
// AgentSpec opt-out; other agents on the same route retain caching.
const agentSpec = {
  id: "uncached", name: "Uncached", instructions: "Answer briefly.",
  model: "anthropic-route", promptCaching: false
};
```

Caching routes declare an own data property `keepsTurnHints: true`, preserved by single-provider wrappers such as retry and deadline. `modelRouter`, `createProviderFailover` and `withModelFallback` declare it only when every child does; a mixed chain (including a provider with `promptCaching: false`) leaves it absent and keeps hints transient. Selection policy, modality filtering and temporarily open circuit breakers do not exclude children from this check. Inherited properties and accessors are not capability declarations. The runtime retains per-turn hints in the transcript with `metadata.omegaTurnHint`; Anthropic sends them in place as mid-conversation system entries on supported models, otherwise as separate `<system-reminder>` blocks. The message breakpoint skips hints. Agent instructions and unmarked governance/approval messages stay in the top-level system prompt. Usage reports `cacheReadInputTokens` and `cacheWriteInputTokens`; deterministic fake-provider tests verify prefix stability, not live cache hit rates.

On direct OpenRouter Chat Completions requests, the primary model and every fallback sent in `models` must support a requested breakpoint. If all are `anthropic/*`, `request.promptCache.breakpoints: ["system", "tools"]` marks the last system text and last function tool. If any candidate is `google/gemini*`, only `lastMessage` can be marked: it selects the last eligible non-system text, not an image or tool call. Any other model family, a proxy endpoint, or `agent.promptCaching: false` disables all markers. A marker requests caching; it does not guarantee a hit. See [OpenRouter's caching guide](https://openrouter.ai/docs/guides/best-practices/prompt-caching).

## Hierarchical swarm with a director

`createHierarchicalSwarm` coordinates existing registered agents through the **caller app**.
It does not construct a child app: ordinary `app.runJson` / `app.run` guardrails,
approvals, tenancy, memory and tracing still apply. This is a bounded orchestration
helper, not a durable checkpoint/resume mechanism.

```ts
import { createHierarchicalSwarm, HierarchicalSwarmError } from "@omega/core";

// app already registers director, researcher and checker with their providers/policies.
const swarm = createHierarchicalSwarm({
  app, director: "director", workers: ["researcher", "checker"], maxLoops: 3,
});
try {
  const { answer, loops, directorRunIds } = await swarm.run("Compare the proposals", {
    orgId: "example-org", userId: "example-user", metadata: { source: "comparison" },
  });
  console.log(answer, loops.length, directorRunIds);
} catch (error) {
  if (error instanceof HierarchicalSwarmError) console.error(error.code, error.failureCode);
  else throw error;
}
```

The director's first decision is `{ orders: [{ workerId, instruction }] }`.
Each worker id must be in the configured roster. All orders in a batch run
concurrently, including repeated orders for one worker. Results retain the director's order sequence,
not completion order. After the entire batch settles, the director receives the
labelled history and returns either new orders or `{ done: true, answer }`.
Unknown fields, empty orders, ambiguous decisions and empty/oversized text are invalid.
A final answer is only allowed after at least one worker batch.

**`maxLoops` counts worker batches (1..10), not director calls.** There is one
initial planning call plus one review call per completed batch, at most
`maxLoops + 1` director calls. The last batch still gets a review; if that review
requests more work instead of finishing, `MAX_LOOPS` is raised without another batch.
Director calls are sequential. JSON parsing/schema validation uses the ordinary
`runJson` contract with **zero repair turns**; its normal JSON extraction rules apply.

The result has exactly `{ answer, loops: [{ orders, results }], directorRunIds }`.
Worker results have host-assigned `workerId`, zero-based `orderIndex`, and `ok`:

- Success: `{ workerId, orderIndex, ok: true, runId, content }`.
- Failure: `{ workerId, orderIndex, ok: false, runId?, code }`.
  A thrown run has `RUN_FAILED` and no run id; raw exception messages are never forwarded.

Declines, handoff requests (not routed), blocked guardrails, context-rot halt/pause,
fail-fast reliability signals, non-met completion receipts (including unchecked),
output truncation and forced turn limits are failures, not successful answers.
Worker failures become data for the next review. Director failures raise
`DIRECTOR_FAILED` with a sanitized `failureCode` and bounded `runId` when available,
even when `runJson` parsed valid JSON. Malformed JSON/schema/decisions raise
`INVALID_PLAN`; invalid configuration, tasks or options raise `INVALID_CONFIG`,
`INVALID_TASK` or `INVALID_OPTIONS`. Errors never retain raw runs or provider messages.
The helper does not infer refusal from ordinary free-form prose.

Every prompt is an immutable JSON string with a fixed host directive, role and
protocol label; task, worker instructions and outputs remain JSON-encoded data.
Labels are assigned by the host, never taken from model output. This framing is not
an authorization boundary: continue to configure each agent's tools and policies.
Only own `userId`, `orgId`, `workspaceId`, `sessionId`, `metadata`, `signal` and
`traceParent` are forwarded. Prototype-only tenancy and get-trap-only Proxy tenancy
are rejected before any agent runs; Object.prototype pollution is ignored. Other
inherited input fields are ignored. Safe option bags and nested metadata/trace
objects are copied separately per run (the cancellation signal is intentionally
shared). All other caller options are ignored without reading them: no shared
journal, pending tool turn, receipt carry, checkpoint, completion contract, history,
model override, handoff routing, callbacks or structured-output options. Every participant
receives a fresh host-owned `history: []`, preventing implicit thread-history loading
and unlabelled cross-participant/session replay. Caller tenancy and session ids are
preserved. Ordinary app-configured thread-store writes still occur when `sessionId`
is supplied, including raw worker output before this helper classifies it; storage
retention and access policies remain the caller's responsibility.

Exported `HIERARCHICAL_SWARM_LIMITS` documents the hard bounds: 1..16 unique workers
(distinct from the director), 1..16 orders per batch, 1..10 batches; ids at most 256
UTF-16 code units; task, instruction, answer and each worker result at most 32,768.
Worker content must be nonempty text (or at most 128 text-only content parts joined
with newlines). Raw director text is capped at 1,048,576 code units independently of
the parsed fields. Metadata must be finite JSON, at most 32,768 serialized code
units, 1,024 visited values, depth 8 (root depth 0), and keys at most 256 code units;
cycles, sparse arrays and non-JSON values reject. Trace ids/spans use nonzero lowercase
W3C hexadecimal ids; trace state is at most 512 code units. Nothing is silently
truncated: oversized worker output becomes `OUTPUT_TOO_LARGE`, oversized director
output fails, and oversized caller inputs reject before calls. These bounds cap the
helper's history, not the caller app's internal tool/model turns or token spending;
configure those budgets and cancellation on the app/agents as usual. The new tests
use only deterministic in-process providers, not live-provider evidence.

## Route a task to a named architecture

`createSwarmRouter` dispatches one named architecture on the app's registered agents. `sequential`, `parallel` and `flow` use `createAgentFlow`; `group-chat`, `mixture`, `hierarchical` and `majority-voting` use their corresponding primitives. The router does not choose a strategy with an LLM. All listed strategies are constructed at creation, but a separate mixture aggregator's id is resolved when its run starts.

The router tries `fallback` in order after a typed strategy failure, including a thrown `SwarmRouterError`. Other errors propagate directly, and a workflow at an approval gate is returned as `waiting`. Caller abort stops fallback and rejects with the exact `signal.reason` if defined, or an `AbortError` otherwise. `onFallback` is a synchronous observation hook; log `from` and `to` rather than the original error in shared logs. Use a fallback only if rerunning the work is safe. See [Swarm router troubleshooting](../../docs/public-docs/orchestration/swarm-router.md#troubleshooting) for `onFallback`, `all_failed`, `workflow_failed` and abort.

```ts
import { createSwarmRouter } from "@omega/core";

const router = createSwarmRouter({ app, type: "mixture", agents: ["analyst", "critic"], aggregator: "editor", fallback: ["sequential"] });
const run = await router.run("Summarize the incident");
console.log(run.strategy, run.failures.map(({ strategy }) => strategy)); // e.g. "sequential", ["mixture"]
console.log(run.result);                 // the primitive's own result, typed by strategy
```

Options: `agents` (registered ids: the chain, branches, members, proposers, workers or voters), `flow` (defaults to the agents chained with `->`), `aggregator`, `layers`, `maxConcurrency`, `minAnswers` and `timeoutMs` (mixture only; see [Mixture of agents](#mixture-of-agents)), `director` and `maxLoops` (hierarchical, default 1 loop), and `maxMessages` (group-chat, defaults to the number of agents capped at 200). `parallel` and `flow` have no router concurrency cap; use `createAgentFlow(...).run(input, { maxConcurrency })` directly to limit runs per step. The router snapshots `agents` and `fallback` at creation. `run(task, { signal?, sessionId?, userId?, orgId?, workspaceId? })` forwards the signal and identity to each strategy; majority-voting voters get explicit empty history. Mixture participants also get an explicit empty history.

## Heavy swarm: specialist roles and a synthesis

`createHeavySwarm` answers one question with a team of generated specialists. A planner
writes one focused sub-question per role, the roles answer concurrently, and a
synthesizer composes the final answer from every role's output.

```ts
import { createHeavySwarm, HeavySwarmError } from "@omega/core";

// app has a default agent (its model is used) or pass `model`.
const swarm = createHeavySwarm({ app, maxRounds: 2, concurrency: 2 });
try {
  const { answer, roles, rounds } = await swarm.run("Should we move the queue to Postgres?", {
    userId: "user-1", signal: AbortSignal.timeout(60_000),
  });
  console.log(answer, rounds.length);
  for (const entry of roles) console.log(entry.role, entry.question, "output" in entry ? entry.output : entry.error);
} catch (error) {
  if (error instanceof HeavySwarmError) console.error(error.code, error.roles);
  else throw error;
}
```

> **Sessions with `maxRounds` above 1.** The caller's `sessionId` records nothing from the
> swarm: every run, the returned synthesis round included, runs on a derived session id
> (`<sessionId>/heavy-swarm/...`). Only with `maxRounds` 1 does the synthesis run in the
> caller's session. See the run options below.

Options: `app` (an `OmegaApp`), `model` (defaults to the app's default agent's model),
`roles` (1..16 `{ name, instructions, tools? }`, defaults to `HEAVY_SWARM_DEFAULT_ROLES`:
research, analysis, alternatives and verification), `synthesizer` (a registered agent id
run with `app.run`; defaults to a generated synthesizer), `maxRounds` (integer 1..3,
default 1), `concurrency` (integer 1..16, default the number of roles) and
`unguardedGeneratedAgents` (see below). Out-of-range values throw `RangeError`; malformed
roles or ids, and a role tool name the app's tool registry does not hold, throw `TypeError`;
an unregistered `synthesizer` throws `app.getAgent`'s `Unknown agent` error.

The planner, the roles and the default synthesizer are generated agent specs run through
the app's controller, as an inline workflow agent step is, with a strict tool allowlist:
a role is offered only the tools its `tools` lists (none by default), and the planner and
synthesizer are offered none. Nothing is registered on the app.

Generated agents declare no guardrails, so the guardrails your registered agents declare do
not run on them. The swarm fails closed: when `app.declaresAgentGuardrails()` is true and no
`synthesizer` is given, `createHeavySwarm` throws a `TypeError` that names
`unguardedGeneratedAgents: true`. That read is true when any agent in the app's own registry
(the default one included) declares guardrails, at any stage, or when the runtime has checks
attached to an agent: passed to `registerAgent` as `guardrailChecks`, or carried by a workflow
the app ran. It never reads a caller-supplied `knownAgents` option. `run` repeats the check
before the first model call and before each generated synthesis round, so an agent registered
after construction, or during a run, rejects with the same `TypeError` and no later round runs.
An app-level `guardrailChecks` entry that no agent declares does not trip the check. Either pass a registered `synthesizer`, or set
`unguardedGeneratedAgents: true` to run every generated agent without them on purpose. A
registered `synthesizer` runs only the guardrails it declares itself; the swarm adds none.

Each role receives its sub-question in a host-labelled `task` field and the original question
in a separate `reference` field. The planner writes the sub-questions from the question, so
a `task` is only as trustworthy as the question: a role that carries tools acts on text the
question's author can steer, so give tools only to roles whose question source you trust.
The planner's reply must contain
the JSON object `{ "questions": { "<role>": "<sub-question>" } }` (the whole reply, or a
fenced or embedded object, as `runJson` extracts it) with exactly one non-empty sub-question
per role; a reply without one throws `HeavySwarmError` with code `INVALID_PLAN`, before any
role runs. Its `cause` is an Error naming what failed (no JSON object, a schema violation, an
empty sub-question), built by the host: it never repeats the reply text.

The result is `{ answer, roles, rounds, stopReason }`. `roles` follows the configured role order, each
entry `{ role, question, output }` or `{ role, question, error }`; `output` is the role's raw
text, on which no guardrail ran. A failing role
(for example, a rejected run, blank text, a decline, a blocked guardrail, an unrouted
handoff or a defined `outputTruncation`) is recorded and the synthesizer
sees it marked `failed`; the swarm fails only when every role fails (`ALL_ROLES_FAILED`).
The planner and synthesizer failing throw `PLANNER_FAILED` and `SYNTHESIZER_FAILED`, with the
original error on `cause`; every `HeavySwarmError` carries the role results so far on `roles`.

With `maxRounds` above 1 (which needs a role named `verification`), each extra round asks
the verification role to review the current answer; its objections and the previous answer
go back to the synthesizer, and the round is recorded as `{ round, answer, objections }`.
Refinement stops early when the reply, trimmed, is exactly `NO_OBJECTIONS`, or when the review
or the revision run fails: the last good round's answer stands (an abort still rejects).
`stopReason` says which, without the error: `max_rounds` (every round ran), `no_objections`,
`verification_failed` or `synthesis_failed` (a round above 1 failed; it is not added to `rounds`).

Only own `userId`, `orgId`, `workspaceId`, `metadata` (copied), `signal` and `traceParent`
are forwarded to every run, read once per run. `history` is accepted and never forwarded:
every run starts with `history: []`. With `maxRounds` 1 the single synthesis run is the
returned one and runs in the caller's `sessionId`. With `maxRounds` above 1 the returned
round is not known before it runs, so every synthesis round runs on a derived id
(`<sessionId>/heavy-swarm/synthesizer-r<N>`) and the caller's session receives nothing. The
planner, role and verifier runs always get derived ids (`<sessionId>/heavy-swarm/planner`,
`<sessionId>/heavy-swarm/role-<name>`, `<sessionId>/heavy-swarm/verifier`). With no
`sessionId`, none is passed. Any other own run option, non-enumerable and symbol-keyed
included (`journal`, `pendingToolTurn`, `receiptCarry`, `handoffResume`, `agentId`, `model`,
`maxToolCalls`, ...), is refused with a `TypeError` before any run. An aborted `signal` rejects with its reason
(never a `HeavySwarmError`), starts no further role or synthesis, and also wins over a run
that ignored the signal and resolved anyway. Prompts are JSON data with a fixed host stage label; that framing is not
an authorization boundary, so keep configuring tools and policies on the app. The tests use
deterministic `functionModel` providers only, not live-provider evidence.

## Build a team from a task

`buildAgentTeam` asks an existing registered planner agent for a roster and architecture, validates the entire response, and builds a sequential, parallel, flow or group-chat team. Generated members run on the caller's own app, with all of its runtime policies and its existing tool registry, without registering or replacing agents.

```ts
import { buildAgentTeam, AgentTeamBuilderError } from "@omega/core";

// app already has a planner, its provider, the lookup tool, and the caller's policies.
try {
  const { plan, team, spec } = await buildAgentTeam("Research and review a migration plan", {
    app,
    plannerAgentId: "planner",
    maxAgents: 4,                         // required integer, 1..16
    architectures: ["sequential", "parallel"],
    allowedTools: ["lookup"],              // explicit registered names; default []
    execute: false                        // default: only plan/build
  });
  console.log(plan.architecture, plan.agents);
  console.log(spec); // { architecture, flow?, agents: AgentSpec[] } keyed by plan id, reusable without the planner
  console.log(team.members); // frozen [{ id: planId, executionId }, ...] in roster order
  const result = await team.run({ input: "Review the migration", sessionId: "migration-1" });
  console.log(result);
} catch (error) {
  if (error instanceof AgentTeamBuilderError) console.error(error.rule, error.message);
  else throw error;
}
```

The structured planner contract is `{ architecture, agents: [{ id, description, instructions, tools? }], flow? }`. It is passed through the existing `app.runJson` path with a strict JSON schema, `additionalProperties: false`, and zero structured-output repair turns. A task must be nonblank and at most 64,000 characters. Plans require 1..`maxAgents` members, unique ids matching `/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/`, nonblank descriptions of at most 2,048 characters, and nonblank instructions of at most 16,000 characters. Tools must be unique names in `allowedTools`, itself an explicit subset of the app's registered tools. Omitted/empty member tools mean **no tools**, never all registered tools. In every architecture, generated member runs enforce a strict per-member tool allowlist: enabling tool forging on the caller app does not automatically expose forge controls or adopted tools beyond the member's validated list, and calls outside that list are denied. The builder enables this through `stepHooks.agentRunOptions`; workflow hooks may enable `strictToolAllowlist` but cannot relax an existing strict restriction. Group-chat bids run through `app.runJson` on a per-run app view whose controller adds `strictToolAllowlist: true` to every member run, so the same restriction applies. Generated agents use the planner's model; the planner cannot select other models or add runtime settings through its response. Returned plans and their nested arrays/member records are frozen.

Plan ids remain the visible roster names (`AgentSpec.name`), not runtime identities. Every generated `AgentSpec.id` combines a bounded plan-id prefix, a per-build cryptographic nonce from `createId`, and a roster index. The full execution id matches the same 64-character id pattern; the index prevents collisions when long plan ids share a truncated prefix. Identical plans built separately have independent execution identities. `team.members` is a frozen roster-order array of frozen `{ id, executionId }` mappings. Use `executionId` to correlate runtime events, policy contexts and the `agentId` in agent-step output summaries; repeated runs of that team retain the mapping. Registering a caller agent under a plan name after building, including between sequential members, does not give generated work that caller identity or replace its guardrail checks.

Execution ids are opaque handles for the built team, not ids to register on the caller app. The builder checks them against the registry at build time and before each run, rejecting a collision before workflow preparation can attach guardrail checks. A nonce is not a registry reservation: applications must not deliberately register a returned execution id during an in-flight run.

Supported architectures (`sequential` and `parallel` are the default `architectures` allowlist; `flow` and `group-chat` are opt-in):

- **sequential** uses `defineTeam`, runs in roster order, and passes the original input and the previous agent's output to the next. `team.run` returns the unchanged `AgentWorkflowRunOutput`; its `output` is the final agent's content.
- **parallel** uses an explicit workflow fan-out/join, with concurrency bounded by the validated roster size. Every member gets the same input. It returns `AgentWorkflowRunOutput`, whose `output.inputs` contains member run summaries in roster order, not completion order.

**Swarm is not supported by the builder yet.** `createSwarm` constructs a new app rather than sharing the caller's enforcement. Including `"swarm"` in `architectures` throws `AgentTeamBuilderError` with rule `architecture` before any planner call. The planner schema excludes it, and a plan naming it is also rejected with rule `architecture`.

- **flow** runs the plan's `flow` string (for example `a -> b, c`: `b` and `c` in parallel after `a`) through `createAgentFlow` and returns its `OmegaAgentFlowRunOutput`. The flow must parse with `parseAgentFlow`, be at most 4,096 characters, name only generated ids, and reference them at most 16 times in total (an id repeated across steps counts each time, so a run makes at most 16 member runs); otherwise the plan fails rule `flow`. `flow` is forbidden on other architectures.
- **group-chat** runs the members through `createGroupChat` and returns its `GroupChatResult` tagged `architecture: "group-chat"`; transcript `agentId`s are execution ids. `maxMessages` (1..200) defaults to one per member. The input must be a string. Group chat forwards `signal` and the identity fields, but it has no trace or metadata channel, so `team.run` with `metadata` or `traceParent` fails with rule `input` before any member runs.

`team.run`'s type follows `architectures`: builds that cannot produce a group chat (the default sequential/parallel, or any list without `group-chat`) keep `Promise<AgentWorkflowRunOutput>`. When `architectures` may contain `group-chat`, it is `AgentWorkflowRunOutput | AgentTeamGroupChatRunOutput`; narrow with `"architecture" in result`. An `architectures` value typed only as `AgentTeamArchitecture[]` gets the union.

Both engines resolve members by id, so each run gives them a run-scoped view of the caller app whose agent registry also holds the generated roster; the caller app's registry is never changed, and its runtime, tools and policies apply as for the other architectures.

`spec` is the validated team as `{ architecture, flow?, agents }`, with plan ids as agent ids and the planner's model, so it can be run again without the planner, for example `createAgentFlow({ flow: spec.flow!, agents: spec.agents, options: { providers } })`.

`team.run` accepts a string or `{ input, sessionId?, userId?, orgId?, workspaceId?, metadata?, signal?, traceParent? }`; it does not accept conversation history. `execute: true` runs the validated team **once** on the original task and returns `{ plan, team, spec, result }`; otherwise the return is `{ plan, team, spec }`. Subsequent `team.run(...)` calls are independent requested executions. Execution retains the workflow's result/error semantics, including `status: "failed"` for failed workflow steps.

**`team.app === app`**: there is no child app, options copy, or rebuilt tool registry, and the builder takes no `appOptions`. Sequential and parallel call the caller's `app.runWorkflow` with the validated generated specs inline; flow and group-chat run on a per-run view of the same app. The caller app is the single source of enforcement: registry-level input validation/timeouts, approval handlers, `unannotatedTools`, `approvalRequired`, `approvalRiskThreshold`, pre-action authorization, guardrails, model middleware, budgets, sandbox factories, memory/write policies and configured stores stay in force. Generated members also inherit the planner's guardrail declarations and their resolved checks; unreadable planner guardrails fail with rule `policy`.

Allowing a tool in a plan does **not** approve or authorize it: the caller's own runtime policies still decide whether it may execute, including with `execute: true` and for every supported architecture. The caller's registered agents, default agent and tool registry are not replaced by building/running the team; generated specs are kept in the workflow, not exposed as separately registered members for reconfiguration. The runtime and configured stores are shared, not isolated. The registered planner still runs under the caller app and may use its existing capabilities; “no execution on invalid plans” refers to generated members, not that planner call.

Tenancy fields (`userId`, `orgId`, `workspaceId`) are checked on the original `team.run` input before it is copied: a field supplied only by a Proxy get trap rejects with `TypeError` before any generated model/tool call. Descriptor-backed ids propagate to each generated workflow member and tool call. Other input fields retain own-field reads.

Configuration/planning failures throw `AgentTeamBuilderError` with a stable `rule` (`options`, `max_agents`, `agents`, `agent_id`, `duplicate_id`, `description`, `instructions`, `tools`, `architecture`, `flow`, `schema`, `planner`, `planner_json`, `input`, or `policy`; `unsupported_architecture` stays in the type for compatibility but is no longer thrown). No generated member runs after a rejected plan, including when `execute: true`. Plan ids must be unique and must not reuse the id of an agent registered on `app` at build time (`duplicate_id`). Runtime execution ids are separately generated rather than planner-controlled, so later registration of a plan name does not alias the identity that caller middleware, guardrails or approvals key on. An execution id already registered at build/run entry also fails with `duplicate_id`. Provider diagnostics and rejected model text are not copied into these error messages. The focused tests are deterministic scripted-provider/deferred-concurrency fixtures, not live-model evidence.

## Final answers from tools

Set `toolUseBehavior` on `agent({...})`, a `runAgent` definition, or an `AgentSpec` to use a function-tool result as the answer without a separate model synthesis call:

- `"run_llm_again"` (default): return tool results to the model and continue the existing loop.
- `"stop_on_first_tool"`: use the first eligible tool result in the turn's call order.
- `{ stopAtTools: ["lookup", "calculate"] }`: continue normally until a named tool succeeds; use the first matching result in call order.
- `(results, context) => ({ isFinalOutput: true, finalOutput: value })`: choose a custom answer. The callback may return a promise. Return `{ isFinalOutput: false }` to continue the normal loop.

The callback receives this turn's successful registered function-tool results, in call order, plus the run context, zero-based `turn` and optional cancellation `signal`. It is called once per eligible batch, after every sibling has settled and the tool turn has been committed. Stop modes select an answer; they do not cancel sibling tool executions. A handoff or existing reliability/context-rot halt takes precedence. Pending approvals suspend the run before selection; denied calls, failed tools, handoff tools and reviewer responses are not eligible results. An approval-required tool can supply an answer only after approval and successful execution.

Strings become `RunOutput.content` unchanged. Other JSON-safe values, including `null`, become JSON text; `runJson` parses and validates them through its existing output contract, including a custom parser. Callback exceptions throw `OmegaToolUseBehaviorError` with `code: "callback_failed"`; malformed decisions and non-JSON-safe answers have `invalid_decision` and `invalid_final_output` codes. Undefined answers, non-finite numbers, functions, symbols, bigint, sparse arrays, cycles and custom object prototypes are rejected rather than silently coerced. Error messages and failure traces do not expose callback exception text or rejected values.

Selected output goes through the same final-answer completion checks, verifiers, output guardrails, transcript, memory and run-finished path as a model answer. There is no additional provider turn just to restate an accepted result. Configured completion/verifier repairs and `runJson` schema repairs still apply and can request another model turn; use their existing zero-repair options when a failed check must stop immediately. A `tool.output.selected` trace identifies the selection without pretending a second `model.responded` event occurred. Streaming presentations release the checked answer rather than the tool-turn preamble.

Callback behaviors are in-process configuration: reattach the function after loading a JSON-serialized spec. The existing runtime `onToolResult` directive `{ action: "finalize" }` is different: it still requests a final, tool-free model turn. Omitting `toolUseBehavior` leaves that behavior unchanged. Deterministic coverage is in [`src/tool-use-behavior.test.ts`](src/tool-use-behavior.test.ts).

## Named, versioned artifacts

`ArtifactService` adds a filename/version catalog over an existing `ArtifactFS`; it does not replace the content-addressed blob store. Construct it with `new ArtifactService(createArtifactFs({ root: ".omega/artifacts" }))`, or supply an existing store. The service and its types are exported from `@omega/core`.

Each operation takes a scope `{ appName, userId, sessionId, orgId?, workspaceId? }`:

- `save(scope, filename, bytesOrPart, { mimeType? })` returns a new numeric version, starting at **0**. Concurrent saves allocate distinct consecutive versions. Pass a `Uint8Array`, a text part (`{ type: "text", text }`), or a binary part with inline base64 `data`. URL-only parts are rejected, not fetched. The MIME type comes from the option, then the part, then `text/plain` for text or `application/octet-stream` otherwise, and is stored as given.
- `load(scope, filename, version?)` returns `{ bytes, mimeType, declaredMimeType, detectedMimeType, version, ref }`, or `undefined` when absent. `mimeType` is the type given to `save`, and `declaredMimeType` repeats it; `detectedMimeType` is the type found in the bytes, or `application/octet-stream` when they do not match a known type. Go by `detectedMimeType` before you show or serve content from someone you do not trust. Omitting the version reads latest; explicit versions never fall back to latest. Blob reads retain `ArtifactFS` integrity checks. Identical bytes share the same blob ref even when saved under different filenames, MIME types or versions.
- `listFilenames(scope)` returns sorted visible names; `listVersions(scope, filename)` returns ascending versions.
- `delete(scope, filename)` removes all that filename's catalog versions, not shared blobs. A small version watermark remains: saving the filename again continues its sequence rather than reusing a deleted version number. Deleting an absent name is harmless.

Ordinary names are session-scoped. Names beginning with `user:` are visible in every session of the same user **within the same application, organization and workspace**. Omitted organization/workspace ids are separate partitions, never wildcards. A session-local scope may omit `userId`; `user:` operations require an explicit user. Filenames are non-empty, at most 255 UTF-8 bytes, and cannot contain `/`, `\\`, NUL, or the path segments `.` / `..`; `user:` alone is invalid.

The default catalog is in memory for stores without an absolute local filesystem root (including S3). A local store automatically gets `.artifact-catalog.json` under its root, outside its content shards. New service instances reuse it; atomic replacement and a local process-shared file lock serialize catalog updates. `{ catalog: "memory" }` explicitly chooses a service-local, nonpersistent catalog even with a disk blob store. Keep the catalog with its blob store when backing up or moving it. No new storage dependency is required.

For tools, pass `artifactService` and optionally `artifactAppName` to `new OmegaRuntime(...)`. The runtime supplies `context.artifacts` with the same five operations **without the scope argument**, bound once to the checked run identity and session. `artifactAppName` defaults to the agent id; set it explicitly to share an application namespace across agents. Metadata and tool arguments cannot override this identity. No artifact service is created implicitly by the runtime; `context.artifacts` is absent unless the host injects one. A host can also call `service.bind(scope)` to get the same snapshot-bound operations outside a run.

The deterministic coverage is in [`src/artifact-service.test.ts`](src/artifact-service.test.ts).

## Majority voting

`createMajorityVoting({ app, voters, answerSchema?, normalize?, tieBreaker? })` runs **1–32 voter entries concurrently** on the same task. Each entry casts one vote (repeated agent ids run independently). It uses your existing `OmegaApp`, not a reconstructed app: registered tools, approvals, guardrails, tracing, memory and runtime policies remain in force for voters and the optional judge.

<!-- verified-by: packages/core/src/majority-voting.test.ts -->
```ts
import { createMajorityVoting } from "@omega/core";

// app already has these agents registered with your providers and policies.
const voting = createMajorityVoting({
  app,
  voters: ["analyst", "reviewer", "researcher"],
  tieBreaker: "judge" // optional; called only when the leading count is tied
});
const result = await voting.run("Which option should we choose?", {
  userId: "user-1", orgId: "org-1", workspaceId: "workspace-1"
});
// result = {
//   winner: "Option A", // original representative answer, not its comparison key
//   votes: [{ agentId: "analyst", answer: "Option A", key: "option a" }, ...],
//   counts: { "option a": 2, "option b": 1 },
//   failures: [],
//   decidedBy: "majority"
// }
```

`run(task, runOptions?)` accepts the same task forms as `app.run` (text, content parts or a `RunInput` object) and the per-run-safe fields of `OmegaAppRunOptions`. Defined `pendingToolTurn`, `receiptCarry` or `handoffResume` values (including `null`) are rejected before **any** voter or judge launches, in both text and structured modes. These checkpoints belong to one original run and journal epoch; voting does not support per-child resume ownership and must not broadcast or re-epoch them. Use `app.run` to resume that original run instead. Absent or `undefined` resume fields are not forwarded to children. Task-level scope, history, session, metadata, signal and trace context are retained for the judge, with the same call-option precedence as the app. Only supported input/option fields are read through the own-field helper (including non-enumerable class getters); unrelated getters are not evaluated. Tenancy is read with `restrictingField`, so an id answered only by a Proxy's get trap is rejected before any voter runs, even if a call option overrides it.

When supplying a `sessionId`, also supply explicit pre-vote `history` (load it once from your thread store, or deliberately pass `[]`). Without it, voting rejects before any child run: the app has no public thread-store reader, so implicit session-history loads cannot safely be isolated from concurrent voter writes. Explicit history is snapshotted before voting and each child receives a detached copy; ordinary app thread-store appends and tenancy remain enabled. With a per-call `journal` or the app's runtime journal default, voting retains the store, run id and tenancy but derives stable separate epochs from the original epoch and voter **index** or judge role. Repeated voter ids do not share tool results; replay requires the same voter ordering and logical run id.

Without `answerSchema`, voters use `app.run`. Text keys default to `answer.trim()`, whitespace collapsed to one space, then JavaScript `toLowerCase()` (locale-independent lowercase, not full Unicode case folding). Text content parts are joined with newlines; non-text parts do not contribute. `normalize(answer): string` replaces this text normalization. With a JSON Schema `answerSchema`, voters use `app.runJson` with validation but `maxRepairs: 0`. Structured voters and the judge must return valid schema-conforming JSON on their first run: repair can return only a later run and hide an earlier policy-halted disposition. Even nonhalting malformed JSON fails closed without repair in this helper; ordinary `app.runJson` repair behavior outside voting is unchanged. The validated JSON answer is the vote; its key is canonical JSON with recursively sorted object keys and unchanged array order. `normalize` is ignored in structured mode.

Successful `votes` and `failures: { agentId, error }[]` retain declaration order, regardless of completion order. Failed runs, blocked guardrails, unresolved handoffs, provider-truncated or structurally declined replies, policy-halted turns (`fail_fast` reliability signals or `pause`/`halt_needs_review` context-rot dispositions), empty text answers, invalid structured outputs and normalization errors are recorded in `failures`, excluded from `counts`, and excluded from the majority denominator. Planning text from a policy-halted turn is not a final answer. Nonhalting `forgiving` and `continue_logged` signals do not disqualify otherwise valid answers. The same final-answer validation applies to text voters, JSON voters and the judge; a policy-halted judge propagates an error. `counts` is a null-prototype dictionary keyed by comparison key (so keys such as `__proto__` are safe). If every voter fails, `OmegaMajorityVotingAllFailedError` is thrown with `code: "majority_voting_all_failed"` and the complete `failures` array; the judge is not invoked. Failure values are original in-process errors: redact them before external logging.

A unique leader with more than half of **successful** votes yields `decidedBy: "majority"`; a unique leader with half or fewer yields `"plurality"`. For tied leaders without a `tieBreaker`, the first declared successful vote among those leaders wins and `decidedBy` is `"none"`. With a `tieBreaker`, the judge receives a JSON user turn containing `instruction`, `task`, and only the tied `candidates: [{ key, answer, count }]`. Candidate answers are data, never interpolated into system instructions. The judge uses `app.runJson` with a schema requiring `{ key: <one tied key> }`; it selects an existing candidate rather than synthesizing a new answer. Judge/provider/guardrail failures or invalid first-run selections propagate instead of silently falling back. A valid selection yields `decidedBy: "tieBreaker"`, without adding a vote or changing counts. In every case `winner` is the first declared successful **original answer** in the selected key's group (a string or `JsonValue`), not an agent id.

## Crew tasks

`defineCrew({ app, tasks })` runs a bounded list of tasks in declaration order on an
existing caller-owned app. Each task names a registered `agent` id, an `id`, a
`description` and an `expectedOutput`. No child app is created: ordinary app
policy, approvals, tenancy and tracing still apply.

```ts
import { defineCrew } from "@omega/core";

const crew = defineCrew({
  app, // your existing createOmega(...) instance, with researcher and writer registered
  tasks: [
    { id: "research", agent: "researcher", description: "Research {topic}",
      expectedOutput: "Three facts about {topic}" },
    { id: "write", agent: "writer", description: "Summarize {topic}",
      expectedOutput: "An object with a summary string", context: ["research"],
      outputSchema: { type: "object", properties: { summary: { type: "string" } },
        required: ["summary"], additionalProperties: false }, maxRetries: 1 }
  ]
});
const result = await crew.kickoff({ topic: "ocean tides" }, { orgId: "org-1" });
// { output: lastOutput, tasks: [{ id, agentId, output, attempts }, ...] }
```

A task with `asyncExecution: true` runs alongside the consecutive async tasks next to
it; the next task without it, or one whose `context` names an async task still
running, waits for those runs first, and the async tasks declared after a waiting
async task start with it. Results keep declaration order, and after a failure the
runs in flight settle before the kickoff rejects with the first failing task in
declaration order.

`context` may name only distinct earlier task ids; forward references, cycles,
missing ids and duplicate task ids are rejected at definition time. Definitions,
context arrays and JSON Schemas are snapshotted. `{name}` placeholders use
`[A-Za-z_][A-Za-z0-9_]*` names; other braces are literal. Strings interpolate as
text, other finite JSON values as JSON. All task templates are preflighted before
the first run, so unknown names or oversized expansions never partially run a
crew. Inputs must be an own-key JSON object; inherited `Object.prototype` values
and trap-only Proxy values cannot supply input data.

Without a schema, output is the run's content (text or JSON content parts). With a
plain JSON Schema, each attempt uses `app.runJson` with `maxRepairs: 0` and
`includeRaw: true`; the crew alone retries parse/schema failures. `maxRetries` is
0..3 (default 1), so `attempts` is 1..4 without a guardrail. Only the last failed output and validation
errors are passed on as host-labelled JSON data, as are requested context outputs;
agent output is never spliced into an instruction section. Empty raw answer content
or a runtime/policy failure stops rather than retries. Completion-contract rejection,
blocked guardrails, decline, handoff, truncation, turn limits, policy halts and
refuted verification cannot become successful task values even if JSON validates.
A task `guardrail(output, { id, attempt })` checks each accepted output (after the
schema): `{ ok: false, feedback }` reruns the task with the rejected output and the
feedback as host-labelled retry data, up to `guardrailMaxRetries` (0..3, default 3,
counted apart from `maxRetries`), then fails with `guardrail_failed`; `{ ok: true, output }`
replaces the output. A guardrail that throws or returns another shape fails `run_failed`.
Approval suspension also rejects; the crew does not automatically resume approval
state. Each attempt sets the host-owned `onModelRefusal: "error"` policy, including
for provider-native refusal metadata. A transcript still on an unfinished tool turn
(such as context-manager escalation) is not a completed task; finalized nonempty
tool answers remain supported. JSON quoting separates data from host instructions; it is not a guarantee
against model prompt injection or the app's independently configured memory.

With a journal-enabled app, `kickoff(inputs, { executionId })` is required: pass the same
`executionId` when retrying or restarting that kickoff and a new one for an independent
kickoff. Each task's journal steps are keyed by the host journal epoch, that `executionId`
and the task id, so a restart replays its own completed tool steps while independent
kickoffs and other host epochs never replay each other's. A kickoff without it is refused
before any run. `executionId` is not forwarded to the app run.

Kickoff accepts only per-run-safe `userId`, `orgId`, `workspaceId`, `sessionId`,
`metadata`, `signal` and `traceParent`, which are forwarded to each run, plus the
kickoff-only `executionId` above, which is never forwarded. Extra JavaScript options are
ignored, never forwarded: no journal, pending tool turn, checkpoints, completion contract, model
override, history or `maxHandoffs`. Tenancy/session ids use restricting descriptor
reads, rejecting trap-only Proxy ids before any call. Metadata is copied per run.
Each attempt uses null-prototype options and a fresh host-owned `history: []`:
`sessionId` still enables ordinary thread-store writes, but stored transcripts are
not replayed across tasks or retries. Only selected context and retry data are
transferred by the crew; independently configured agent memory remains app-owned.
Cancellation is checked before dispatch, after each run and between retries/tasks.
`CrewTaskError` identifies `taskId`, `attempt` (0 for preflight, otherwise one-based),
and a `code`: `invalid_definition`, `invalid_input`, `limit_exceeded`,
`validation_failed`, `guardrail_failed`, `run_failed` or `cancelled`.

Bounds (`CREW_TASK_LIMITS`; characters are UTF-16 code units, JSON budgets include
escaping and punctuation): 1..32 tasks; task/agent ids 128; description and expected
output each 8,192; option ids 256; trace state 512; each input/metadata/schema
string 8,192; all inputs 65,536; schema 32,768; metadata 16,384; each output 65,536;
context/retry data 131,072; entire assembled prompt 131,072. JSON data is limited
to depth 16, 4,096 nodes, 1,024 entries per container and 256-character keys. Cycles,
sparse arrays, nonfinite numbers, functions, custom prototypes and serialization
hooks are rejected, not coerced. Limits are checked during traversal/interpolation,
before unbounded serialization; oversized output stops before the next agent.
These bound orchestration data, not the app's internal model/tool turn budget.
Tests in `src/crew-tasks.test.ts` use deterministic scripted providers, not live
models or external benchmark evidence.

## Guardrail subjects

Checks attached by `guardrailChecks` or an `agent({ guardrails })` item still receive the same `context.text`: string content unchanged, or text parts joined with a newline. Input redactions feed subsequent checks as before.

The runtime also supplies `context.inputItems` at both stages: the original new user turn's content parts, including images, files, events and metadata, before any redaction or modality conversion. A string input becomes one text part. These are detached, deeply frozen copies (also readonly in TypeScript); modifying them cannot modify the caller's input or the model request. They exclude conversation history and generated messages.

For output checks on an agent with an output schema (`agent({ output })` or `runJson`), `context.parsedOutput` holds the deeply frozen JSON value extracted from the current answer. JSON extraction supports whole replies, fenced JSON and JSON spans in prose, selecting a schema-matching fallback when possible. It is `undefined` for input checks, agents without an output schema, or unparseable output. It is the parsed JSON, not a custom `output.parse` transform; `runJson` still performs schema validation and repair. A redaction is reparsed for the next output check. No structured subject is added to guardrail trace events.

### Parallel input checks

Set `executionMode: "parallel"` on a `guardrailChecks` entry or an `agent({ guardrails })` item with a `check`. The default, `"blocking"`, retains the existing order: checks finish before `run.started`, memory recall, sandbox startup or model calls. Blocking checks always finish first, even when declared after a parallel check; a blocking refusal prevents the parallel checks from starting.

Parallel input checks start together after the blocking stage and overlap the agent's first model turn. Every parallel check must accept before the runtime handles the model's tool plan, executes any tool, routes a handoff or releases an answer. Stream callbacks are held while checks are pending. A block-severity tripwire cancels the run's signal immediately, aborts the in-flight provider request, and rejects with `OmegaGuardrailBlockedError` (`code: "guardrail_blocked"`), the same typed error `runJson` uses for a blocking refusal. Its `run` holds the refusal and guardrail outcomes, with no tool results. Traces record `guardrail.blocked` followed by `run.failed`. Under `warn` or `info`, a block verdict remains a recorded flag, not a tripwire.

Passing parallel checks appear as `action: "passed"` in `RunOutput.guardrails` and `guardrail.passed` trace events; successful blocking checks keep their previous no-extra-record behavior. Completed parallel outcomes are ordered by guardrail declaration, not completion timing. A tripwire does not wait for slower checks. Providers and checks should honor their supplied abort signal to stop underlying I/O; the runtime stops waiting even if they do not. Caller cancellation still propagates, and a check that throws fails the run and cancels inference.

Use blocking mode for input redaction and checks that must prevent any model egress. Parallel mode can already have sent the input to the model and diagnostic trace/response hooks when a check refuses it, so it is appropriate for pass/block classification, not sanitization. A parallel input check returning `redact` fails with a `TypeError` instructing it to use blocking mode. Output checks remain sequential regardless of execution mode. Parallel input mode is rejected with custom `dualProcess` executors, whose interface does not carry a per-call abort signal; use the normal model-provider path. Resuming a pending tool turn does not repeat input checks, as before.

## Agent handoffs

Declare allowed target ids in an agent's `handoffs`, and `app.run` routes transfers: up to one hop per registered agent when `maxHandoffs` is unset, the number you pass otherwise, and none with `maxHandoffs: 0`. The reserved `omega_handoff` tool lists registered targets' `description` text (up to 300 characters each, for the first 32 allowed targets). All allowed ids remain selectable; agents without descriptions keep the original tool description.

Models call `omega_handoff` with `{ agent: "billing", reason: "Review ticket", payload: { ticket: { id: 7 } } }`. The optional payload must be a plain JSON object, at most 16 KiB serialized as UTF-8 and eight container levels deep (the root is level one). Invalid payloads return a tool error so the model can retry. Valid payloads reach the destination's context as `metadata.handoffPayload`, exactly like programmatic `HandoffRequest.payload`; omitting payload keeps existing behavior.

Set `handoffPolicies: [{ toAgentId: "billing", contextMode: "last" }]` on the source to choose the carried transcript per route in `app.run`:

- `full` (default): the existing conversation and original-request task.
- `last`: only the original user request (including attachments) and final assistant content, followed by the reason task. Tool calls and results are omitted together.
- `none`: no carried messages; the task contains only the reason and optional JSON payload. Later hops cannot restore the discarded original request.

These modes shape the transferred transcript, not the target's own instructions or independently configured memory. `preserveHandoffHistory` does not override `last` or `none`. Workflow context leases remain separate.

## Judge councils and pro/con debates

Use registered agents on an existing `app` to evaluate candidates or conduct a bounded debate. These helpers use ordinary `app.run` / `app.runJson` calls, retaining the app's tools, guardrails, approvals, tracing and tenancy rather than constructing a less-restricted child app.

<!-- verified-by: packages/core/src/judge-council.test.ts -->
```ts
import { createJudgeCouncil, createDebate, JudgeCouncilAllFailedError } from "@omega/core";

// app already registers judge-a, judge-b, advocate and skeptic with memory: false
// (or recall-only memory with automatic conversation writes disabled).
const council = createJudgeCouncil({
  app,
  judges: ["judge-a", "judge-b"],
  rubric: "Prefer correct, well-supported answers.",
  aggregate: "mean" // default; also "median" or "min"
});
const scored = await council.score("Explain the tradeoffs.", [
  { id: "answer-a", output: "First candidate answer." },
  { id: "answer-b", output: "Second candidate answer." }
], { userId: "reviewer", orgId: "example-org" });
// scored.ranking: [{ candidateId, score }], descending; ties retain input order.
// scored.judges: [{ judgeId, ok: true, scores }] or [{ judgeId, ok: false, error }].

const debate = createDebate({
  app, pro: "advocate", con: "skeptic", judge: "judge-a", rounds: 2
});
const result = await debate.run("Should we adopt this proposal?", {
  userId: "reviewer", orgId: "example-org"
});
// result.transcript: [{ round, side, agentId, content }]
// result.verdict: { winner: "pro" | "con" | "tie", rationale }
```

Each council judge returns `{ scores: [{ candidateId, score, rationale }] }` through `runJson`. A ballot must contain exactly one finite score in `[0, 1]` and a string rationale for every candidate. Duplicate, missing or unknown candidate ids, invalid scores and failed runs reject the entire ballot; successful judges alone contribute to the aggregate. Median averages the middle pair when there are an even number of successful judges. All failures raise `JudgeCouncilAllFailedError`, whose `judges` property retains per-judge diagnostics. Judge ids and candidate ids must be nonempty and unique; candidate outputs are strings.

Debates require an integer `rounds` from **1 through 10**, inclusive. Each round runs pro, then con, before a final structured judge verdict. A failed, refused, blocked, truncated or unresolved turn stops the debate. Council and verdict replies receive zero schema-repair calls. Candidate outputs and prior debate turns travel as JSON-encoded user data, never as system instructions or replayed assistant messages; a verdict quoted inside an argument does not substitute for the final judge's validated verdict. This structural boundary is not a guarantee that a live model will resist every prompt-injection attempt.

Both helpers accept ordinary `OmegaAppRunOptions`; tenancy ids use the runtime's descriptor-backed restriction rules, including rejection of trap-only Proxy identities. Cancellation propagates. Limits apply **per agent run**; pass a shared `toolCallBudget` for a shared tool cap. Handoff routing is disabled, and pending-turn, receipt and handoff continuations are rejected. Automatic thread-history loading is disabled to keep generated turns out of later agents' assistant history; explicit caller `history` is preserved. Explicit and app-default tool journals receive distinct, stable participant/round epochs. Reusing a journal run id and epoch replays the same logical orchestration; independent orchestrations need fresh caller journal identity.

All participants are resolved and checked before dispatch. Use absent/disabled memory, or recall-only memory with both automatic conversation-write flags (`writeUserMessages` and `writeAssistantMessages`) false or absent. Write-enabled presets such as session/workspace memory are rejected rather than silently changing the caller's policies: otherwise generated arguments could reenter later system messages through recall. Existing recall-only memory is retained. Hosts must separately prevent tools, hooks, learning pipelines or concurrent writers from feeding generated outputs back into peer memory; these helpers do not sandbox those mechanisms.

Unsuccessful completion or adversarial-verification receipts reject the ballot, turn or verdict even when its JSON is schema-valid. Multipart text arguments are joined with newlines; non-text content parts are rejected rather than silently omitted. Tests use deterministic scripted/function providers, not live-model evaluation evidence.

## Eval judges and tool trajectories

`EvalRunner` and `evaluateJudge` apply built-in output, tool and trace judges. The name-only `tool.sequence` judge keeps its `names` parameter and lowercase `exact`, `prefix` and `subsequence` modes unchanged; `tool.use_correctness` checks allowed/expected tool names and defect penalties. Use `tool.trajectory` when the arguments must be correct too:

<!-- verified-by: packages/core/src/eval-tool-trajectory.test.ts -->
```json
{
  "kind": "tool.trajectory",
  "params": {
    "mode": "IN_ORDER",
    "calls": [
      { "name": "account.lookup", "args": { "id": "acct_1" } },
      { "name": "account.update", "args": { "tier": "enterprise" }, "argsMatch": "subset" },
      { "name": "audit.record" }
    ]
  }
}
```

`EXACT` (the default) requires equal length and order. `IN_ORDER` requires the expected calls as an ordered subsequence, allowing other calls before, between and after them. `ANY_ORDER` ignores order and allows extra calls, but each expectation needs a **distinct actual call**: two identical expectations require two occurrences. Overlapping wildcard/subset expectations are matched with reassignment rather than greedily consuming a call needed by a stricter expectation. Each case's judge score is 1 or 0; existing weighted case scores and suite averages apply.

Omit `args` to accept any arguments. Otherwise arguments are JSON objects compared deeply, independent of object key order but sensitive to array order, types, missing keys and extra keys. Per-call `argsMatch: "subset"` ignores undeclared **top-level** keys only: each declared value (including nested objects and arrays) still compares exactly. `argsMatch: "exact"` is equivalent to omission. An empty expected list passes any trajectory in `IN_ORDER`/`ANY_ORDER`, but only an empty trajectory in `EXACT`. Invalid modes, call names, arguments or argument-match options fail validation before the suite runs, and when scoring directly.

Argument evidence comes from assistant `toolCalls` in `RunOutput.messages`, in message order and then call-array order, not from tool-result content or optional trace details. Keep the complete transcript when scoring saved runs; this judges the model's requested calls, not middleware-rewritten execution arguments or tool success (use `tool.success_rate` for that). Provider argument-parse errors cannot match. Diagnostics include counts and the zero-based `unmatchedExpectedIndex`; an otherwise matching `EXACT` trajectory with extra calls instead reports `unexpectedActualIndex`. Reasons use the existing held-credential masker, and diagnostics never copy call names, ids, argument keys or values.

## Conversation-level judges

`judgeConversation(options, conversation)` evaluates a whole visible conversation through an existing app's `runJson` path. It retains that app's guardrails, tracing, tenancy and approval policies; it does not create a child app or call a provider directly. Register a dedicated least-privileged judge agent (typically `tools: []`, `memory: false`).

<!-- verified-by: packages/core/src/conversation-judges.test.ts -->
```ts
import { fromSimulationResult, judgeConversation } from "@omega/core";

// app already registers "judge"; simulationResult is an existing SimulationResult.
const judgment = await judgeConversation({
  app,
  judgeAgentId: "judge",
  criteria: "task_success",
  threshold: 0.8,
  userId: "evaluation-owner",
  orgId: "example-org",
  workspaceId: "evaluation"
}, fromSimulationResult(simulationResult));
// { score: 0..1, passed: boolean, rationale: string, perTurnNotes?: string[] }
```

Alternatively pass a readonly array of `ConversationMessage` objects: `role` is `user`, `assistant` or `tool`; `content` is JSON data (including content-part arrays). Optional `toolCalls`, `toolCallId` and `name` preserve available tool evidence. Input data is detached, must be finite/cycle-free JSON, and is never replayed as live judge messages or executable tool calls. Options and transcript fields use own-property reads; `userId`, `orgId` and `workspaceId` use the same restrictive declaration semantics as the app, including inherited declarations and rejection of trap-only IDs. An optional `signal` forwards cancellation. The simulation adapter does not infer tenancy: pass the judge's scope explicitly.

`criteria` selects one of these fixed rubrics, exported as `CONVERSATION_JUDGE_RUBRICS`:

- **`task_success`:** Evaluate whether the assistant achieved the user's task across the whole conversation. Consider the user's stated goals, constraints, clarifications, and the final outcome. Score 0 for no meaningful progress, 0.5 for partial completion, and 1 for complete, correct fulfillment supported by the visible evidence. Do not assume unobserved actions succeeded.
- **`trajectory_quality`:** Evaluate the quality of the assistant's trajectory across the whole conversation: coherent progress toward the user's goal, appropriate clarification, consistency, recovery from errors, and avoidance of redundant or irrelevant steps. Score 0 for an incoherent or counterproductive trajectory, 0.5 for mixed progress with significant inefficiency, and 1 for consistently effective, well-grounded progress.
- **`tool_use_quality`:** Evaluate tool use across the whole conversation: appropriate tool selection, correct arguments, necessary and efficient calls, interpretation of results, and recovery from tool errors. Score 0 for harmful or wholly incorrect tool use, 0.5 for partly correct use with significant mistakes, and 1 for correct, necessary, well-grounded use. If no tool was needed, appropriate abstention can score 1; if tool evidence is missing, state that limitation rather than inventing calls or results.

Any other non-empty string is a **trusted caller-authored rubric**, used verbatim. The transcript is separately labeled untrusted JSON data, not rubric instructions. This separation is not a guarantee of prompt-injection resistance; never use a judge score as an authorization decision. Tests use deterministic scripted/function providers, not live-model evidence.

`threshold` defaults to `0.8` and must be finite in `[0, 1]`. The caller computes `passed` as `score >= threshold`, ignoring any model-supplied `passed`. Non-numeric, non-finite (including NaN), or out-of-range scores throw `InvalidConversationScoreError` with the rejected `.score`; invalid scores are not repaired, even when the same response has malformed sibling fields or unexpected properties. With a valid score, malformed sibling fields still use `runJson`'s normal schema repair. Other JSON/schema failures retain `runJson`'s normal validation/repair behavior. Optional `perTurnNotes` are strings in retained-message order.

`maxTranscriptChars` defaults to `DEFAULT_MAX_TRANSCRIPT_CHARS` (`32_000`). It is a safe integer of at least 2 and caps the serialized transcript array in **UTF-16 code units**, excluding the rubric and JSON envelope. When necessary, keep the longest contiguous prefix that fits together with the complete final message; omit only the middle. The envelope reports `originalMessages` and `omittedMessages`. If the complete first and last messages (or a lone message) cannot fit, reject with `RangeError` before running instead of splitting messages or corrupting tool JSON. An empty transcript is allowed. This is a message cap, not a guarantee to retain complete user/assistant pairs or every tool dependency.

`fromSimulationResult(result)` provides a detached input/output projection for existing simulations without changing their scores or mutating them. It includes available **model-visible** tool evidence rather than raw host-facing tool results, and excludes system messages, traces, memory, metadata and prior scoring. It is not a reconstruction of every intermediate dialogue message; missing evidence must not be interpreted as proof that no tools ran.

## Functional API tasks

`entrypoint({ name, journal? }, fn)` runs ordinary asynchronous code, while `task(name, fn)` journals each task's JSON result. Invoke with `{ threadId, signal? }`; completed tasks replay for the same entrypoint name and thread. Keep task names and call order stable. The body runs again on each invocation, but successful sibling and nested tasks retain their existing replay identities. Without retry options, a task makes one attempt per invocation; a failed task is retried only by invoking the entrypoint again.

### Bounded automatic task retries

Opt an individual task into retries within **one** invocation using the third argument:

<!-- verified-by: packages/core/src/functional-api-retry.test.ts -->
```ts
import { entrypoint, task } from "@omega/core";

let attempts = 0;
const calculate = task("calculate", (value: number) => {
  if (++attempts < 3) throw new Error("temporary failure");
  return { doubled: value * 2 };
}, {
  retry: {
    maxAttempts: 3,
    initialIntervalMs: 100,
    backoffFactor: 2,
    maxIntervalMs: 1_000,
    jitter: false,
    retryOn: (error) => error instanceof Error
  }
});
const run = entrypoint({ name: "calculation" }, (value: number) => calculate(value));
const result = await run.invoke(21, { threadId: "example" }); // { doubled: 42 }
```

`maxAttempts` is required and counts the initial call (integer **1–10**). Defaults for omitted fields are `initialIntervalMs: 500`, `backoffFactor: 2`, `maxIntervalMs: 128000` and `jitter: true`. Both intervals must be finite and between zero and 2,147,483,647 ms; the factor must be finite and at least 1. The first wait is `min(initialIntervalMs, maxIntervalMs)`; subsequent waits multiply the previous unjittered interval by the factor and cap it again. Full jitter independently scales each capped wait uniformly from zero to that bound. Zero intervals are allowed and still yield to the event loop.

Invalid policies throw `TypeError` when defining the task, before invoking its function. Policy fields are read through the own-field helper and captured at definition, so later mutation does not change a running task's bounds. `retryOn` must be a synchronous function when provided: only `true` permits another attempt; `false` or a thrown classifier error stops immediately and preserves the original task error. Without it, all task failures are eligible until the attempt bound. Cancellation is never retried: an invocation's `AbortSignal` interrupts backoff immediately with its original reason and clears the timer. An already-running function remains responsible for handling its own signal.

A failed one-key model request that may have been sent ends the retrying before `retryOn` is asked: a `OneKeyGatewayOutcomeUnknownError`, or a failure the gateway reported as dispatched, unknown or final, at the top of the error or in its `cause` chain or `errors`. Another attempt could send the request a second time, so `retryOn` can stop more retries but cannot add this one. A failure the gateway reported as not sent retries as usual. The attempts of one task call share one record of the one-key model requests they start. When an attempt fails after it started a request that the gateway reported as dispatched, unknown or final, or that has no answer yet, the task runs once, even when that request succeeded or your code caught its failure and threw an error of its own.

Only the final success or failure updates the task's journal record; intermediate attempts do not create failed records or change `taskId`, `epochId`, `stepId` or idempotency keys. Each parent attempt resets its nested call sequence, allowing completed children to replay without shifting later siblings. Exhaustion rethrows the last task error unchanged. Re-invoking an exhausted task still creates a fresh journal attempt as before. Task functions may execute more than once: use idempotent effects and keep nested names/order deterministic. Outside an entrypoint, tasks continue to call their function directly, without journaling or automatic retries.

Retries do **not** join background descendants between attempts or after the parent's final outcome. When the next attempt calls the same child step, it reuses that child's in-flight work instead of executing its body again; completed children replay their single journaled result. A child waiting for its parent's result therefore cannot block the parent's retry merely because it is still running, including through native `Promise.resolve(...)` adoption or an async wrapper. Descendants the next attempt does not call continue under their own journal records, just as they do after a final parent outcome. Their ordinary errors do not replace that outcome. Backoff remains abortable without cancelling those functions, which must handle their own signal.

`interrupt()` is suspension control flow, never a retryable failure. Reusing a child that suspends propagates the suspension without rerunning its body or passing the signal to `retryOn`. Suspended step identities remain suspended for the rest of that invocation, even after their promises settle. A descendant suspension observed during backoff prevents the next parent attempt from starting. A later invoke with `resume` starts a fresh invocation and replays completed children before continuing the interrupted work; code before the interrupt can run again on resume. Keep interrupt control flow unhandled, or rethrow it with `isFunctionalInterrupt` as described below.

Intermediate failures emit `workflow.step.retrying` trace events with only `{ attempt, errorClass }` in `data` (one-based failed-attempt number and class name, never messages, stacks, arguments or thrown values). Non-Error throws use `UnknownError`. Pass a `trace: TraceSink` alongside `retry` to collect these events, or use the configured default sink. Trace ids use the thread id and run ids use the task journal's idempotency key. Trace writes are best-effort and do not block retry/backoff or override task outcomes. Without a retry policy, no new trace events or journal fields are produced.

## Simulations

`SimulationRunner` runs scripted `SimulationScenario.turns` through `OmegaRuntime` with a shared session. For an LLM-backed user, use the additive `UserSimulationScenario` contract and `parseUserSimulationScenario` (or `assertUserSimulationScenario`). Register a separate user provider under `userModel` in the same runtime's `ProviderRegistry`; it is selected independently of the agent's model.

<!-- verified-by: packages/core/src/simulation-user.test.ts -->
```ts
import { SimulationRunner, parseUserSimulationScenario } from "@omega/core";

// runtime already registers both the agent's provider and "customer-model".
const scenario = parseUserSimulationScenario({
  id: "security-onboarding",
  kind: "simulatedUser",
  startingPrompt: "Can you help me evaluate your service?",
  conversationPlan: "Ask about security, then pricing. Finish once both are answered.",
  persona: { id: "skeptical-admin", traits: ["skeptical", "enterprise"] },
  userModel: "customer-model",
  maxTurns: 8,
  sessionId: "onboarding-session",
  judges: [{ kind: "output.contains", params: { text: "security" }, required: false }]
});
const result = await new SimulationRunner({ runtime, agent }).runScenario(scenario);
console.log(result.metadata?.stopReason);
```

`id`, `kind`, `startingPrompt`, `conversationPlan`, `userModel` and `maxTurns` are required. Prompts, plans and provider ids must be non-empty strings. `maxTurns` is an integer from **1 to 50**, including the starting prompt (`MAX_SIMULATION_USER_TURNS`). Optional persona, session/user/workspace ids, judges, pass threshold and metadata have the same purposes as in scripted scenarios. The additive parser validates these settings and copies only own properties of plain or null-prototype option objects; inherited settings never supply defaults. It does not widen the old parser or `SimulationScenario` type. A scenario already accepted by `parseSimulationScenario` retains the scripted path even if its unknown fields collide with the new discriminator.

The starting prompt is always the first agent input; it does not require a user-model call. Subsequent user-model requests contain only simulation instructions, the plan/persona and the visible transcript (actual user text and final assistant text). They are direct provider requests with a fresh simulated-user spec, no tools, no tested-agent instructions, no agent memory and no internal/tool transcript. Tool calls returned by that provider are never executed. Agent turns continue through the ordinary runtime and simulation judge path, with the same session, user and workspace ids. Each simulated agent turn uses the scripted-turn run inputs (same session, user and workspace ids) but sends the current user message only, with no `history`: unlike scripted conversation cases, a simulated user does not carry the run transcript. Earlier turns reach the agent only through what the runtime itself keeps for that session (for example configured memory), so text an input guardrail redacted or blocked, or an output guardrail emptied, is never re-sent from the simulation. Every completed turn result records the actual user message as `input`; scenario judges run on every completed agent turn, preserving weighted scores, required judges and the pass threshold.

Results set `metadata.simulatedUser: true` and `metadata.stopReason` to one of:

- `finished`: the **whole** user-model reply, after trimming surrounding whitespace, is `</finished>`. The token is not sent to the agent; an embedded token or a starting prompt containing it is ordinary input.
- `maxTurns`: the conversation reached its configured bound. No further user-model request is made.
- `agentError`: `runtime.run` rejected, including failures of its internal trace-sink calls; no later turns run. Completed results are retained, and the failed attempt contributes one failed turn and a zero to the aggregate score. It has no fabricated `RunOutput`/turn result. The result always fails, even when no turn completed. Exception text is not copied into result metadata. User-generation failures and simulation-level judge/trace failures outside `runtime.run` still reject rather than being mislabeled as agent failures.

Starting and generated user messages are capped at **8,000 UTF-16 code units** (`MAX_SIMULATION_USER_MESSAGE_LENGTH`). Oversized text throws the exported `SimulationUserMessageTooLongError` with `limit` and `length` before that message reaches the agent; it is not silently truncated. Generated content must be non-empty, non-whitespace text (strings or text parts). An own provider `decline` rejects user generation even when content is present, without including its provider reason in the error. Empty or non-text replies also reject before another agent turn; returned user-provider tool calls are never executed. Non-text final agent content is omitted from the user model's visible transcript.

The conversation cap bounds agent turns and user requests, not provider latency, total tokens or cost. Direct user-model requests do not inherit agent runtime spend limits, retries or memory; configure the registered provider's own controls as needed. This is simulation evidence, not a real user study or external benchmark. The tests above use deterministic local providers, not live models.

### Route input schemas

Add `inputSchema` to a source agent's route policy, for example `handoffPolicies: [{ toAgentId: "billing", inputSchema: { type: "object", required: ["ticketId"], properties: { ticketId: { type: "string" } }, additionalProperties: false } }]`. That route now requires a payload such as `{ ticketId: "ticket-7" }` before control can transfer. Policies are portable in `AgentSpec` JSON as well as the `agent()` builder.

The reserved tool keeps its object-shaped parameters (`agent`, `reason`, `payload`). Its **payload description** advertises each configured target and the complete JSON Schema as an `{ agent, inputSchema }` record, rather than a root discriminated union. Provider schema dialects differ: Vertex's function-declaration emitter strips keywords including `$ref`, `$defs`, and `additionalProperties`. Description-based guidance preserves the route schema verbatim across those providers; runtime validation, not provider enforcement, is authoritative. Routes without a schema keep the optional payload behavior, and an agent with no configured route schemas gets the byte-identical tool definition.

Validation uses the same `validateAgainstSchema` dialect as ordinary tool inputs: types, required properties, enum/const, array items, `additionalProperties: false`, bounds, patterns, supported formats, composition, and local `$ref` pointers rooted in the route schema. Unsupported keywords (including remote references, an unknown `format` and `multipleOf`) are not enforced, just as for tools. Configured schemas are trusted application configuration, not a sandbox for untrusted schemas.

A mismatch returns a bounded tool error with static failure categories (required field, type, additional property, or other constraint), never payload values, property names, or schema literals. The source can correct its payload within the existing tool-call and turn budgets; no handoff or handoff approval occurs for the rejected request. Provider-native handoffs are checked too, with invalid requests fed back through the tool retry path. Valid payloads keep the existing context, approval, trace, and journal paths. Workflow agent nodes with `handoffs: "route"` use this same runtime validation before their existing successor routing; their payload remains the existing handoff envelope in the destination step input.

For agents with a schema-restricted handoff route, native handoffs are captured once alongside the live provider response. The bounded JSON payload copy is frozen and validated for its captured target; approval and routing receive that same validated copy, even if provider getters later change. Capturing a valid handoff does not rebuild the response, and agents without a declared schema-restricted route keep their existing response path.

A per-route `onHandoff(input, ctx)` callback is not included; callback ordering relative to durable replay and approval remains a follow-up. Use the existing destination payload path for target initialization.

## Agent flow strings

`createAgentFlow` compiles a one-line multi-agent plan onto the existing durable workflow engine. `->` sequences steps; `,` runs a step's agents concurrently in one superstep. Names are registered `AgentSpec.id` values, not display names.

<!-- verified-by: packages/core/src/agent-flow.test.ts -->
```ts
import { createAgentFlow, type AgentSpec } from "@omega/core";

// Keyless demonstration; supply your configured providers through options for real agents.
const agents: AgentSpec[] = ["Planner", "Tech", "Market", "Legal", "Writer"].map((id) => ({
  id, name: id, instructions: `Act as ${id}.`, model: "echo", tools: []
}));
const flow = createAgentFlow({
  flow: "Planner -> Tech, Market, Legal -> Writer",
  agents
});
const result = await flow.run({ input: "Review this launch plan", orgId: "my-org" });
if (result.status === "succeeded") console.log(result.output);
else console.log(result.status, result.failedAgentIds);

flow.rearrange("Planner -> Writer");
const shorter = await flow.run({ input: "Review the revised plan", orgId: "my-org" });
```

Alternatively, `createAgentFlow({ flow: "Planner -> Tech, Market, Legal -> Writer", app })` reuses an existing app. With `agents`, use `options: { providers, tools, ... }` for `createOmega` configuration. Supply exactly one of `agents` or `app`; `options` belongs only to the former. Rearrangement validates and atomically swaps only the graph, in linear time in the flow string, agent occurrences and their handoff policies. It does not reconstruct agents, providers or the runtime, and in-flight runs keep their original plan. Invalid rearrangements leave the old plan unchanged.

The first step receives the run input. A single preceding agent contributes its content unchanged; a parallel preceding step contributes an ordered JSON list of `{ agentId, content }`, serialized as JSON text for the next agents. For the example, Writer receives Tech, Market and Legal in that order, regardless of completion order, and starts only after all three succeed. The final `output` is the last agent's content, or that labelled list when the last step is parallel. `results` groups workflow step records by agent id; repeating an agent in different steps runs it twice and retains both records. `failedAgentIds` names failed agents; failures return `status: "failed"` without running downstream steps, just like the underlying engine. Engine-level failures can have no failed agent id; inspect `output` and `steps` too.

For compiled flows, a flow step's output is captured as JSON when the step completes. The engine uses the checkpoint JSON serializer once at completion and deeply freezes the detached snapshot before exposing `workflow.step.finished`; the event's output and stored output are the same snapshot. Retained references, input getters and tool-result hooks cannot change that captured value for later steps. Generated parallel fan-in reads only its required predecessor snapshots, preserving labels and declaration order without serializing the full state root for each join. Checkpoints retain the existing JSON format. Before `workflow.started` on resume, both the execution-output map and restored step outputs are detached and deeply frozen, whether history comes from `previousSteps` or checkpoint `state.steps`; restored output slots are protected too. Mutating caller-retained persisted outputs cannot change downstream input, `results`, or newly written checkpoint step history, and the caller's records are not frozen in place. These semantics are bound to the compiled graph's internal identity: copied/reconstructed graphs and ordinary workflows retain the engine's existing serialization path, completion behavior and mutable restored history.

**Handoff approvals fail closed across parallel joins.** If A has `handoffPolicies: [{ toAgentId: "Writer", requireApproval: true }]`, both creation and rearrangement reject `A, B -> Writer` with `OmegaAgentFlowError.code === "approval_across_parallel_step"`; the message names `A -> Writer`. The same rule rejects a single source whose target occurs beyond a generated join, such as `A -> B, C -> Writer`. Run and resume recheck this rule against the effective execution-time registry before any agent starts, including registrations replaced after compilation and per-run agent overrides in direct `app.runWorkflow(flow.workflow, ...)` / `app.resumeWorkflow(flow.workflow, ...)` calls. Approvals are not threaded through joins. Direct `A -> Writer` (also `A -> B, Writer`) retains the existing engine gate: it waits for approval, fails on denial, and runs Writer only after approved resume. Policies without `requireApproval: true`, or targets absent from the downstream flow, do not trigger this rule. An invalid rearrangement leaves the active plan unchanged.

`parseAgentFlow(text)` is pure and returns a deeply frozen list of `{ agentIds }` steps. Whitespace around names and operators is ignored; ids are case-sensitive and may contain ASCII letters, digits, `_`, `.`, `:` and `-`. Whitespace inside an id, other characters and operator syntax are rejected. `OmegaAgentFlowError.code` is `empty_flow`, `empty_step` (also an empty comma member), `duplicate_agent` (within one step), `invalid_characters`, `unknown_agent`, or `approval_across_parallel_step`. The last two are checked against the app at creation/rearrangement, not by the registry-free parser. Errors also expose zero-based `stepIndex` and `agentId` when applicable.

### Checkpoint, resume and cancel

`run({ input, signal, orgId, workspaceId, userId, sessionId, metadata, traceParent }, controls)` passes the same envelope through `app.runWorkflow`. Controls are `onEvent`, `stepHooks`, `breakpoints`, `maxConcurrency`, `maxSupersteps` and `subgraphs`. The app's tool approval policies and guardrails remain in force; flow strings add no approval-bypass or handoff-routing behavior. A concurrency cap can limit a parallel step. The engine's default superstep limit is 64; a parallel step also needs a fan-in superstep. Cancellation propagates to in-flight agent providers and prevents later steps from starting.

The returned `workflow`, checkpoints, steps and trace events use the engine's existing format. **Persistence is host-configured, not automatic:** capture `const workflow = flow.workflow` before running and save `workflow.checkpointed` snapshots with an existing `WorkflowRunStore` via `onEvent` for crash durability. Saving only the final result does not protect a run killed before it returns. The deterministic test demonstrates checkpoint snapshots in `FileWorkflowRunStore`, then a newly constructed flow resuming after a simulated Writer crash without re-running the completed agents.

Resume the same normalized flow with `flow.resume(stored.input, { checkpoint, previousSteps, previousCheckpoints })`; the last two fields are optional because checkpoints already carry step state. All run controls are accepted on resume too. Plan-bound node ids reject checkpoints from a different rearrangement. To resume an older plan, construct another flow with its original string and the same configured app. Use the existing workflow-store ownership/claim APIs in a multi-tenant or multi-worker host; this wrapper does not authorize checkpoint access or coordinate concurrent resumptions. External effects of a step interrupted before its checkpoint retain the underlying engine's replay semantics, not an exactly-once guarantee.

## Workflow fork and replay

`planWorkflowFork` builds a new run from a stored checkpoint without changing the original. Pass its `input` (including `metadata`), `checkpoint`, `previousSteps` and `previousCheckpoints` to the normal workflow resume API. Without a patch it replays; `replace`, `add` and `remove` operations edit JSON Pointers inside outputs of nodes that finished in the chosen checkpoint's superstep, then recompute routing. Approval and wait decisions are not editable, and gates after the checkpoint ask again.

To fork **inside a direct child workflow**, pass `child: { nodeId: "W" }` and set `checkpointId` to an id from that step's `childRuns[0].checkpoints`. For a `map` node, select the child record by `index` and pass `child: { nodeId: "W", itemIndex: 1 }`. Patch node ids are local to the child: after `c1`, editing `c1`'s output changes `c2`'s edge input without executing `c1` again. The plan reopens the parent checkpoint where `W` last ran, resumes the chosen child from its checkpoint, reuses successful map siblings, and continues the parent with the new output. Lineage is exposed as `plan.child` and persisted in `plan.input.metadata.workflowChildFork`, including the original child run and checkpoint ids, parent checkpoint id, parent node id and optional item index. Persist the full checkpoint and plan input to resume an interrupted fork on a fresh runner; no process-local seed is required.

For a child started by `omegaCommand.send`, use that step's `send:<hash>` execution id as `child.nodeId`, not the target declaration id; maps still require `itemIndex`. The execution id scopes decisions, lineage and isolated-session identity, while graph compatibility is checked against the original child declaration. Reopening a child removes its pending Send reservations from the superseded output before the replacement output routes again. Other producers' pending or completed Send siblings are retained. Removed reservations appear in `nowUnreachable`. Send child forks use the declared loop's recorded pass and entry boundary to refuse already-advanced loops; valid fork previews include reachable declared loop-body nodes as well as known execution ids.

Completed-superstep child checkpoint history is retained on the newest step record, including after success. The current interrupted point remains in `child.checkpoint`; earlier interrupted points are found in the source's parent checkpoint snapshots. Older stored runs cannot recover history they never recorded. Parent-only fork requests retain their existing behavior. The selector addresses one child level, not a recursive namespace: deeper addresses are refused with `WorkflowForkError` code `fork_child_level`. A missing checkpoint in the selected child is `checkpoint_not_found`; a parent checkpoint whose loop has already advanced past that child is `checkpoint_not_forkable`. Nested workflows may still execute normally within the selected child. Persisting child history increases stored-run size, particularly for large maps.

### Nested workflow conversational sessions

A `workflow` or `map` node can set `config.childSession: "isolated"` alongside `config.workflow`. Each child then gets a deterministic session id derived from the parent session, parent workflow id, node id and (for a map) item index. Siblings and the parent no longer share **session-scoped** conversational memory; agents within one child still share that child's session. The derived id is inspectable as `step.childRuns[i].sessionId` and survives checkpoint serialization, resume, retries and forks. Without an explicit parent session, the original parent run id supplies a checkpointed seed, including for a fork before the child first ran. Independent runs without a parent session get separate sessions; repeated runs with the same explicit parent session and node/item address reuse the same child session. A fork reuses memory identity, not a historical snapshot of the memory store.

Public runtime and workflow run/resume inputs cannot use the reserved `workflow_child_session_` prefix: they throw `ReservedSessionIdError` before memory access. Workflow boundaries, including app run/resume, capture the descriptor-backed session id once and retain that checked value through cancellation and node timeouts; an omitted session stays omitted. Internal child admission is not exported by `@omega/core` or `@omega/core/workflow-validation`. Compatible runner/runtime copies in the same JavaScript realm share one-shot admission for the exact input object and session. An injected asynchronous runtime wrapper may await instrumentation before forwarding that same object; copying or serializing it does not carry admission. Runtime entry consumes admission synchronously, and a wrapper that settles without forwarding leaves no reusable admission. Code in the same realm is trusted: the shared admission registry is process state, not an isolation boundary against arbitrary in-process extensions. The exact-object rule protects ordinary inputs and their serialized copies, not hostile code that holds the same object.

On resume, child ids are re-derived from the checkpointed lineage seed and the workflow/node/item address, not authorized by a restored `childRuns` record. A mismatched restored id or descendant seed throws `WorkflowChildSessionMismatchError` from `@omega/core/workflow-validation` (code `workflow_child_session_mismatch`) before any resumed node runs. Keep the original lineage seed when persisting or forking checkpoints; changing the resume input's parent session does not replace that seed. Older records without an explicit child id use the derived identity; a restored isolated id without sufficient lineage is refused. Checkpoints remain application-owned state: this consistency check is not a signature or an authorization mechanism for arbitrary checkpoint replacement.

Omitting `childSession`, or setting it to `"shared"`, preserves the existing behavior and record shape; other node kinds and values are rejected. Child input/output mapping is unchanged: use `config.input` / `config.inputFrom` to select the payload, and the child's final output (or `config.outputFrom`) still returns to the parent. No parent conversational history is copied into an isolated child. This policy isolates session memory, not configured user/workspace/global memory or shared tools: tenancy, cancellation and scoped approval/resume metadata still propagate as before.

## Workflow command results

A workflow node can opt into routing and state updates together by returning an object with an own, top-level `omegaCommand` key. A tool step returns this object directly from its `execute` function (the runner inspects the tool result's `content`), and routes by it only when the tool declares `returnsCommand: true`; an undeclared tool's `omegaCommand` is ordinary output and the step takes its ordinary edges. Other structured node outputs use the same shape:

<!-- verified-by: packages/core/src/workflow-command.test.ts -->
```ts
const route = tool({
  name: "route",
  description: "Choose the queue for a request.",
  inputSchema: { request: "string" },
  returnsCommand: true,
  execute: () => ({
    omegaCommand: {
      goto: "billing",
      update: { route: "billing" },
      payload: { billing: { invoice: 42 } }
    }
  })
});
```

Declare both `router -> billing` and `router -> support` edges in the workflow first. This result activates only `billing`, even if ordinary edge conditions or fallback selection would choose `support`. `goto` can also be an array, such as `["billing", "support"]`, to select multiple successors. Duplicate destinations do not schedule a node twice; edge and node declaration order, not array order or completion timing, determines scheduling. A destination must be a target of this node's declared outgoing edges, not merely another node in the graph. An undeclared destination fails the run with the fixed message `Workflow command goto must name a declared successor.` before any successor starts; the invalid result is not retried. A malformed command fails with `Invalid workflow command.`; `goto` must be a nonempty string or nonempty array of nonempty strings, and `update` and `payload`, when present, must be objects.

`update` becomes the node's normal output: this example records `{ route: "billing" }` at `checkpoint.state.nodes.router`, available to later steps as `{{nodes.router.route}}`. It replaces this node's output, rather than merging into the run input, metadata, or other nodes' outputs. An omitted update is `{}`. The original structured return remains in the step result (and tool result) for inspection. A graph can additionally declare [shared state channels](#workflow-shared-state-channels) to reduce these updates into persistent graph-wide values and allow update-only commands.

Each selected successor receives its own entry from `payload` as its edge input; here billing receives `{ invoice: 42 }`. A present `null` is preserved. Without an entry, the successor receives the update through the ordinary edge-input path. Explicit successor `config.input` / `config.inputFrom` settings still take precedence, and multiple matched parents retain the normal join-input behavior. Declared loop edges retain their existing pass and exit bounds; only an explicit destination payload replaces their usual loop input.

Checkpoints persist the matched edges, next nodes, normal node outputs, and command destination payloads. Resuming an `after_superstep` checkpoint immediately after the router keeps the same choices and inputs without re-running the router, including on a fresh runner after JSON serialization. The additional `state.commandPayloads` field is written only for commands. Returns without a top-level command retain ordinary outputs, conditions, fallback routing, and checkpoint shape; `omegaCommand` nested in application data and JSON-looking agent text are not commands.

Scheduling cost: a deep-frozen static DAG definition (the workflow, its node/edge/entry lists, every node, edge and config frozen, with plain data fields) is scheduled from a pending-target frontier, visiting each node and edge a bounded number of times. Any other definition, including one a callback may mutate during the run, keeps the general per-barrier scan with unchanged results.

**Limits:** routing is local to declared successors in the current workflow. Parent-graph routing (`Command.PARENT`) is not supported; a command is not an arbitrary jump or a way around loop limits or approval gates.

**Limits:** routing is local to declared successors in the current workflow, or, with `graph: "PARENT"` below, of the enclosing `workflow` step. A command is not an arbitrary jump or a way around loop limits or approval gates.

### Routing the parent graph from a child workflow

A step inside a child workflow run by a `workflow` node can end the child and route the **parent** graph instead, like LangGraph's `Command(goto=..., graph=Command.PARENT, update=...)`:

<!-- verified-by: packages/core/src/workflow-command-parent.test.ts -->
```ts
return { omegaCommand: { graph: "PARENT", goto: "billing", update: { route: "billing" } } };
```

The child routes nothing further and finishes once that superstep's other steps have settled; its run output (and the `workflow` step's output) is the ordinary command `{ omegaCommand: { goto: "billing", update: { route: "billing" } } }`, so the parent applies it exactly as above: `goto` must name a declared successor of the `workflow` node (else `Workflow command goto must name a declared successor.`), and in a state-declaring parent `update` reduces into its declared channels (an undeclared channel fails with `state_channel_undeclared`). `config.outputFrom` does not apply to such a child. The command is journaled on the child's checkpoints (`state.parentCommand`) and on the child run (`parentCommand`); resuming the parent after the step, or re-running the step from a failed checkpoint, does not run the child again or apply the update twice. These failures, a `graph` other than `"PARENT"`, a `PARENT` command with `send`, one at the top level or from a `map` item, and a second one in the same child run are result-contract failures that are never retried.

### Workflow agent handoffs

Add `handoffs: "route"` to an **agent node** (not its `config` or `AgentSpec`) to honour its returned `RunOutput.handoff` inside the workflow:

<!-- verified-by: packages/core/src/workflow-handoff-routing.test.ts -->
```ts
const routerNode = {
  id: "router", kind: "agent", handoffs: "route", config: { agentId: "triage" }
} as const;
```

The target agent id must identify exactly one agent node among **this node's declared outgoing successors**. Only that destination is selected, through the same `omegaCommand` machinery above; ordinary conditions/fallbacks are replaced, but loop bounds and approval gates still apply. Parallel edges to the same successor are not ambiguous and deliver its input once. Inline successor agents and the sole-registered-agent default resolve as they do for execution.

The destination's default edge input is `{ toAgentId, reason, payload? }`: the handoff request, with `payload` omitted when absent. The reserved `omega_handoff` transfer tool currently supplies the target and reason; a provider/runtime-supplied `HandoffRequest` may also carry a JSON-object payload. The source's normal serialized run output stays in `nodes.<source>`, with an added `handoff` containing that same object. Explicit successor input mappings still take precedence; for example `config: { agentId: "billing", inputFrom: "nodes.router.handoff.payload" }` selects only the payload. Multiple matched parents use the usual join-input behavior.

The source step result records the generated `omegaCommand` (`goto`, `update`, destination `payload`), and the normal Command interaction trace records only selected edges. Checkpoints persist the selected edges, frontier and `state.commandPayloads`; JSON round-trip/resume does not rerun the source or choose a different branch. An unknown/non-successor target or two successor nodes using the same target agent fails the source step without retrying it or running its successors. These are `WorkflowHandoffRoutingError` result-contract failures; the step and failure trace carry `metadata.failure` equal to `handoff_target_not_successor` or `handoff_target_ambiguous`.

A resumed handoff approval applies to the displayed route and input at that waiting checkpoint. If several incoming routes need approval, the runner retains earlier acceptances for the same receiving step while it waits for the others. Changing a route or its reviewed input requires a fresh decision. A child workflow or map item retains only its own acceptances. Checkpoints that stored acceptances by edge alias alone require review again.

From the builder, `agentStep(id, agent, { handoffs: "route" })` sets it on the step's node. Non-agent nodes cannot set `handoffs: "route"`. Without the option, returned handoffs remain ignored and existing output/routing/checkpoint shapes are unchanged. An opted-in agent that returns no handoff also uses normal edges and output shapes. This option does not enable application-level handoff chaining or permit a jump outside declared edges.

## An agent as a typed tool

`createAgentTool` wraps an existing agent as a `ToolDefinition`. Give it a JSON input schema, a `mapInput` function that produces the child's input string or content parts, and a `selectOutput` function that selects a JSON value from the child's `RunOutput`. Add the returned tool to the parent's `tools` as usual.

```ts
import { agent, createAgentTool } from "@omega/core";

const specialist = agent({
  name: "Specialist", instructions: "Answer the self-contained question.",
  model: "echo", tools: [], memory: false
});
const askSpecialist = createAgentTool<{ question: string }, { answer: string }>({
  name: "ask_specialist",
  description: "Ask the specialist one self-contained question.",
  agent: specialist,
  inputSchema: {
    type: "object", properties: { question: { type: "string", minLength: 1 } },
    required: ["question"], additionalProperties: false
  },
  mapInput: ({ question }) => question,
  selectOutput: (output) => ({ answer: String(output.content) }),
  outputSchema: {
    type: "object", properties: { answer: { type: "string" } },
    required: ["answer"], additionalProperties: false
  }
});
```

For a standalone agent, `options` accepts child `runAgent` configuration such as `providers`, tools, approvals, memory stores and budgets, but not its per-run `run` options. For a child already registered on an app, replace `agent` and `options` with `app` and `agentId`; the adapter uses that app's existing run path and configuration. Mapping and selection may be asynchronous.

The adapter validates arguments against the same JSON Schema subset as ordinary tools **before** mapping or starting the child, including when registry validation is disabled. The runtime's reserved root `callId` transport field is excluded from both validation and `mapInput`; genuine undeclared arguments still fail closed schemas, and nested `callId` fields remain ordinary data. The selector returns the JSON tool content directly, not a text envelope. There is no 8,000-character delegation clip or adapter-specific JSON result size limit. Existing runtime secret screening still applies; an optional model-context admission gate may shorten the model-facing message while retaining the structured tool result. Keep selected output within the consuming model's context budget.

Set the optional top-level `outputSchema` to enforce a return contract **after** `selectOutput` resolves. An output-only support check first verifies the entire schema, including unused definitions and every composition branch, then passes a private schema snapshot to `validateAgainstSchema`. This is a strict subset, not a full JSON Schema implementation; ordinary **input** validation is unchanged. Valid selected values are returned unchanged: no coercion, cloning, wrapping or clipping of the result. A mismatch throws an error named `AgentToolOutputValidationError` with code `output_schema_mismatch` and the fixed message `Agent tool output is invalid (output_schema_mismatch).`

Unsupported or malformed contracts throw `AgentToolOutputSchemaError`, code `output_schema_unsupported`, with the fixed message `Agent tool output schema is unsupported (output_schema_unsupported).` Static data-property declarations are checked when the tool is created. Dynamic declarations (option getters or proxies) are checked at call time, and static contracts are rechecked on each call so later mutations cannot silently disable validation. Neither error includes selected values, schema values, property paths or validator details. At call time, the registry's default error policy converts either error into a normal tool result (`ok: false`, `content: null`), letting the parent continue; an explicit `toolErrors: "raise"` policy still raises. Other validator exceptions remain masked as `Agent tool failed.`

Supported constraints are `type` (including type arrays and `integer`), `const`, `enum`, `properties` with object or `true` subschemas, `required`, boolean or empty-object `additionalProperties`, object or `true` `items`, `minimum`/`maximum`, `minLength`/`maxLength`, `minItems`/`maxItems`, compilable `pattern`, checked `format` values (`date-time`, `date`, `time`, `email`, `uri`, `uuid`, `ipv4`, `ipv6`, `hostname`), and nonempty `anyOf`/`oneOf`/`allOf` plus `not`. Acyclic local JSON-pointer `$ref`s to object schemas are supported, with `$defs` and `definitions`. Descriptive `title`, `description`, `$comment`, `default`, `examples`, `example`, `deprecated`, `readOnly` and `writeOnly` are allowed; their literal data is not interpreted as a schema. Everything else is refused rather than skipped, including `exclusiveMinimum`, `patternProperties`, tuple items, `false` property/item schemas, schema-valued additional-property constraints, unknown formats, unresolved/non-local/recursive references and dialect/scope switches (`$schema`, `$id`, `$anchor`). Schema contents must be plain JSON data: schema getters, proxies, custom prototypes and cycles are refused without evaluating them.

Schema snapshotting and support/reference checking each have a **maximum depth of 64** (root depth zero) and an independent **10,000-visit budget**. Snapshot visits include objects, arrays, primitive values and repeated references to shared objects, including literal annotation data; each distinct object or array is copied only once into a frozen snapshot. Support checking counts subschema visits (including cached targets), checked `type`/`required` array entries and each local-reference pointer hop; a pointer may contain at most 64 segments. Cached subtree heights enforce depth limits even when a shared fragment or reference target was first checked along a shorter path. Child counts are checked before allocating snapshot containers, and traversal budgets are checked before processing descendants. Exceeding either limit produces the same value-free `output_schema_unsupported` configuration error, both at creation and on the post-selection recheck. Ordinary schemas within these limits keep the validation behavior described above.

Without an explicit `outputSchema`, selected results keep their existing behavior, even when the child declares its own structured output contract. That child contract is **not** implicitly adopted as the tool's return contract, since selection may change the shape. Likewise, `annotations.outputSchema` remains descriptive rather than enforcing this check. The option uses descriptor-aware `restrictingField` reads inside the masked output boundary: declared class/base fields and getter receivers are honored, an `Object.prototype.outputSchema` default or getter is ignored, and an output contract supplied only through a Proxy's `get` trap is refused with the typed configuration error rather than silently omitted.

Only mapped input is sent as the user turn: the adapter does not copy the parent's history, current turn, metadata or session id. Caller organization, user and workspace ids are retained for tenant scoping through descriptor-aware reads: `Object.prototype` defaults are ignored, identities supplied only by a Proxy's `get` trap refuse the call, and each identity getter is read once. The child's own configured memory and tool policies still apply; use `memory: false` if the child must see no recalled memory. Parent cancellation and a supplied tool context `deadlineAtMs` propagate to the child and bound asynchronous mapping and selection too. Expired or non-finite deadlines refuse the call before child execution. Ordinary parent-run cancellation still rejects the parent run through its existing cancellation path.

`memoryMode` sets how the child keeps context and waits. It defaults to `"thread"`:

| `memoryMode` | Earlier delegations | Child approval wait |
| --- | --- | --- |
| `"thread"` (default) | The last 16 mapped inputs and child answers of the same parent thread (the caller's org, workspace, user and session ids) and tool name, as history; never the child's tool turns | Suspends durably |
| `"invocation"` | None | Suspends durably |
| `"stateless"` | None | A failed call (`Agent tool failed.`) |

Every delegation runs in a fresh child session in all three modes, so a child journal never replays one delegation's tool results into the next; a resumed delegation continues in the session it suspended in. Thread history is kept in the tool's process memory, for at most 256 threads; a restart starts each thread over. For a registered-app child, the history passed from a thread's second delegation on takes precedence over the app's `threadStore`. Any other `memoryMode` value throws a `TypeError` when the tool is created.

A durable suspension works like this. The child's `approveTool` throws to wait for a person, or a child tool suspends with the child's own journal. The child checkpoints its pending turn, and the adapter throws a `ToolSuspension` that carries that turn and the child session id. In a parent run with a durable tool `journal`, the parent journals that state, checkpoints its own pending turn through `onToolApprovalPending` and rejects with the child's error. Resume the parent with that `pendingToolTurn`, from the same journal store, after a restart if need be. The call then runs again with the journaled state, and the child resumes its own pending turn without dispatching its model again and asks its `approveTool` for the decision. An approval runs the child's tool; a refusal reaches the child as a refused tool result. A parent run without a journal, and a direct `execute`, keep the failed call. A child without a journal of its own runs the other calls of its pending turn again on resume.

Child exceptions, provider-native refusals, blocked guardrails, `fail_fast` tool failures, context-review halts, truncated output, unresolved handoffs and mapper/selector errors produce a failed tool result (`ok: false`, `content: null`, `error: "Agent tool failed."`). Child exception messages, refusal details and incomplete output are not sent to the parent. The selector is not called for those child outcomes. Supply `annotations` appropriate to the child's effects; the adapter does not assume the child is read-only or inherit the parent's provider, approvals or budgets. It performs no parent artifact/state write-back.

The adapter always declares that it owns a nested model provider. It does not claim a shared spend-ledger binding for an arbitrary child runtime, even if caller annotations name one or the primary provider alone has one. A parent using a block-mode `spendBudget` therefore refuses the adapter before model dispatch rather than allowing child calls outside its ceiling. This applies to both standalone and registered-app children; the reserved nested-provider and ledger metadata cannot be overridden through `annotations`.

Deterministic coverage is in [`src/agent-as-tool.test.ts`](src/agent-as-tool.test.ts), including a scripted parent/child tool loop, root transport-field filtering, input isolation and validation, hard-budget admission, descriptor-aware caller identity, failures/refusals, cancellation/deadlines and a 12,000-character structured result. [`src/agent-as-tool-output-schema.test.ts`](src/agent-as-tool-output-schema.test.ts) adds selected-result identity and validation, parent continuation on mismatch, bounded private errors, descriptor/prototype behavior and opt-in-only contracts. Both suites use scripted providers, not live model calls.

## Remember the active specialist across turns

`createSwarmSession` wraps an existing registered-agent runner with host-owned active-agent storage. It starts each turn at the stored agent id, or `defaultAgent` for a new session or an id outside `agents`. When the runner resolves, the wrapper awaits `store.set(sessionId, output.agentId)`: a completed handoff to `billing` makes the next turn start at `billing`. A rejected run never calls `set`, including when an unknown stored id fell back to the default.

For an app that already registers `main` and `billing`, wrap its run method once:

```ts
import { createSwarmSession } from "@omega/core";

// Replace this process-local example with the host's database for restart persistence.
const activeAgents = new Map<string, string>();
const swarm = createSwarmSession({
  run: (input, options) => app.run(input, options),
  store: {
    get: (sessionId) => activeAgents.get(sessionId),
    set: (sessionId, agentId) => { activeAgents.set(sessionId, agentId); }
  },
  defaultAgent: "main",
  agents: ["main", "billing"] // ids already registered with app
});

await swarm.run("Please refund my invoice.", { sessionId: "conversation-1", maxHandoffs: 2 });
await swarm.run("When does it arrive?", { sessionId: "conversation-1", maxHandoffs: 2 });
await swarm.run("Hello.", { sessionId: "conversation-2" }); // starts at main
```

`agents` is the list of registered ids, not new agent definitions; `defaultAgent` must be in it. Native routing still owns handoff allowlists, approvals and hop limits. `app.run` follows handoffs unless `maxHandoffs` is 0; other app run controls, including `history`, identity, cancellation and callbacks, pass through unchanged. A resolved result is the persistence boundary; returned refusals or un-routed handoff requests retain the runner's existing semantics. This wrapper remembers only the active id, not conversation history, and does not migrate harness session records.

Concurrent turns for the **same session are refused**, not queued, from the initial store read through the awaited store write. Reuse one wrapper instance; different session ids can run concurrently and store their active ids independently. Require a non-empty explicit `sessionId` on every turn, and use host-scoped keys to separate conversations and tenants. Hosts with multiple wrapper instances or processes must coordinate turns externally, or use a versioned store (below): plain get/set provides no distributed lock. Store failures propagate to the caller and release the local lock; the host store owns write atomicity, so the wrapper cannot roll back a store that mutates and then rejects. No automatic run retry is performed.

### Share one session across processes

`createSwarmSession` and `createSwarm` detect a **versioned** store, one that also has `getRecord(key)` and accepts `set(key, agentId, { expectedVersion })`. The turn starts from the record it read and writes with that record's version (`0` when there was none). If another wrapper or process moved the session in between, the store throws `SwarmActiveAgentConflictError` (`code: "swarm_active_agent_conflict"`, with `expectedVersion` and `actualVersion`). The wrapper re-reads once. If the other writer saved the same agent, the turn resolves; otherwise the conflict rejects the turn. A turn that started from a saved record and finished on that same agent writes nothing, so it never fights another writer's switch. Plain `get`/`set` stores keep the behaviour above.

A rejected conflict means **the turn already ran**: its model calls and tool side effects happened, and only the active-agent write was refused. The error carries the outcome: `output` (the turn's result), `attemptedAgentId` (the agent it finished on) and `currentAgentId` (the agent the other writer saved). It never includes the raw store record. Do not retry the turn blindly, because that repeats its side effects. Use `error.output`, or tell the user another process answered concurrently. A file-store read error other than a missing file (for example `EACCES`, `EIO`, `EISDIR`), or a malformed SQLite row, rejects before the turn runs. A file record whose content cannot be parsed reads as absent and is overwritten. A malformed SQLite row refuses versioned writes, and an unconditional `set` replaces it at version 1.

Both built-in stores are versioned. `FileSwarmActiveAgentStore` compares and bumps the version under a per-record lock file, and fsyncs the record and then its directory on each write. A record written before versions reads as version 1. An older, unversioned writer keeps writing records that read as version 1, which defeats the fence, so drain and upgrade every legacy writer before relying on it. `SqliteSwarmActiveAgentStore` keeps one row per tenant-scoped key in a single `BEGIN IMMEDIATE` transaction. It takes a caller-owned `node:sqlite` handle and creates its table (default `omega_swarm_active_agents`) on construction:

```ts
import { DatabaseSync } from "node:sqlite";
import { createSwarmSession, SqliteSwarmActiveAgentStore, SwarmActiveAgentConflictError } from "@omega/core";

const store = new SqliteSwarmActiveAgentStore({ database: new DatabaseSync("swarm.db", { timeout: 5000 }) });
const swarm = createSwarmSession({ run: (input, options) => app.run(input, options), store, defaultAgent: "main", agents: ["main", "billing"] });
try {
  await swarm.run("Please refund my invoice.", { sessionId: "conversation-1", orgId: "acme", maxHandoffs: 2 });
} catch (error) {
  if (!(error instanceof SwarmActiveAgentConflictError)) throw error;
  // The turn ran (its tools already executed); another process switched the session to error.currentAgentId.
  // Use error.output instead of retrying the turn.
}
```

The key already combines `orgId`, `workspaceId`, `userId` and `sessionId`, so tenants that share a session id get separate rows. When several processes write, give the database a busy timeout as shown, and do not call `set` inside an open transaction of your own. Coverage: [`src/swarm-active-agent-store.test.ts`](src/swarm-active-agent-store.test.ts) runs two store instances on one file or directory. It checks the concurrent hand-off (exactly one wins, and the loser's error carries its output), a same-agent turn that does not write, stale versions, tenant isolation and records written before versions. It also runs six worker threads that write at once, each with its own SQLite connection or its own file store module (exactly one wins), and checks that an unreadable file record or a malformed SQLite row refuses the turn instead of resetting its version.

## Turn limits

`maxTurns` bounds tool-bearing turns, not total model requests. The default `onTurnLimit: "finalize"` preserves the final tool-free answer request (and its existing bounded recovery); when the numeric boundary forces that request, `RunOutput.stopReason` is `"turn_limit"`. Natural answers and finalization caused by other policies omit the field. `unboundedTurns: true` removes the numeric boundary.

For a strict stop without requesting a final answer, pass `onTurnLimit: "error"` to `new OmegaRuntime`, `createOmega`, or `runAgent`:

```ts
const app = createOmega({ providers: [model], agents: [reader], maxTurns: 2, onTurnLimit: "error" });
try {
  await app.run("Read the next steps.");
} catch (error) {
  if (!(error instanceof OmegaRunLimitExceededError) || error.code !== "OMEGA_TURN_LIMIT") throw error;
  // Two allowed turns have settled; no extra final-response request was sent.
}
```

`OmegaRunLimitExceededError` is exported by `@omega/core`. Its `limit` is the turn cap, `attempted` is the next one-based turn count, and `turn` is that refused turn's zero-based index. `maxModelCalls` remains the separate hard request cap, including finalization requests.

## Tool retries

`await app.run("Read the item", { toolRetry: { maxRetries: 2, initialDelayMs: 100, maxDelayMs: 1000, jitter: false } })` permits three attempts inside each authorized call. `runtime.run`, `session.run` and `runAgent({ run })` accept the same option; omission preserves one attempt. Defaults are 1000 ms initial delay, factor 2, 30000 ms maximum and full jitter. `maxRetries` must be a nonnegative safe integer; delays must be finite and nonnegative and `backoffFactor` finite and at least 1.

Thrown errors retry by default, or only when `retryOn(error, call)` returns true. Input-validation, approval, timeout and abort refusals never retry. Without `tools`, only declared read-only tools retry; with `tools: ["lookup"]`, only listed names retry, including write tools explicitly opted in. Cancellation interrupts backoff and prevents another attempt. Each attempt gets fresh timeout/media cleanup. Exhaustion applies the existing `toolErrors` return/raise policy to the original last error.

`ToolResult.metadata.retryAttempts` and the final `tool.finished` trace contain `{ attempt, ok, durationMs }` records, including raised exhaustion; total `durationMs` includes backoff. Retries do not consume extra model turns or re-enter approval. Optional `sleep(ms, signal)` and `random()` seams make tests deterministic. The callback-bearing policy is a TypeScript run option, not a serialized agent-spec field.

## Model refusals

Run options accept `onModelRefusal: "answer" | "error"`. The default, `"answer"`, keeps provider-marked refusals as final answers with the existing `decline` metadata; it adds no `RunOutput` field. Choose `"error"` on `runtime.run` or `app.run` (also forwarded by sessions and `runAgent`'s `run` options) to reject with `OmegaModelRefusalError`, exported by `@omega/core`:

```ts
try {
  await app.run("Answer the request.", { onModelRefusal: "error" });
} catch (error) {
  if (!(error instanceof OmegaModelRefusalError)) throw error;
  // error.provider, error.model and error.reason describe the refused turn; the answer text is not attached
  // (a refusal can quote sensitive prompt data).
}
```

Only structured provider signals count: normalized `ModelResponse.decline` or a `content_filter`/`refusal` finish reason. Chat refusal fields, Responses refusal parts and Anthropic refusal stops are preserved by their adapters. Ordinary unmarked refusal prose is still an answer. Error mode stops before after-model middleware or tool execution, without retrying; model-response hooks and usage accounting still run. Already-delivered stream deltas are not retracted. Existing provider/transport exceptions remain unchanged.

### Observe a failed model request

Pass `onModelFailure` to `app.run` or `runtime.run` to observe requests that fail
without a response in the main agent loop. The callback receives `runId`, `model`,
`turn`, `startedAt`, and `durationMs`, including when streaming is disabled. It
excludes cancellation and receives no provider error text. A callback error
cannot replace the model failure.

```ts
await app.run("Answer the request.", {
  onModelFailure: ({ model, turn }) => { console.warn(`Model ${model} failed on turn ${turn}`); }
});
```

## Edit a conversation transcript

With a `threadStore` configured, `await session.rewind(2)` removes up to two stored **messages**, not two user/assistant turns. It returns the removed messages oldest first. `await session.clear()` discards that session's transcript. While edits are enabled, a rewind or clear waits for in-flight runs that load the same session's transcript and then runs alone. A rewind called while such a run is in flight rejects after that run ends instead of removing the run's turn. A run that arrives during an edit's store call waits with the reader batch, after the active edit and edits already queued when that batch started. On admission, a top-level run refuses edits still queued behind it. At most 32 edits can queue on one session; additional edits reject. A run that awaits an edit of its own session issued from another async context hangs, because the edit waits for that run; abort the run with its `signal`, pass explicit `history`, or set `threadMutations: false`. Runs on one session do not wait for each other, so nested runs and `majorityVoting` voters sharing a session overlap. Runs with explicit `history` or the `tool` structured strategy, and all runs under `threadMutations: false`, skip this ordering. An edit issued from inside a transcript-loading run rejects instead of waiting for its own run. Use session IDs scoped to their owner. To disable both methods without disabling replay, set `threadMutations: false` on the app. Neither operation erases long-term memory, scoped state, or a caller's separate copy of `history`.

For a preview without editing, use `await store.load(sessionId, { limit: 10 })`. InMemory, File, SQLite, Postgres, MongoDB and SummaryBuffer return the newest window in chronological order, omitting leading assistant messages after limiting. `maxMessages` can further shorten the window; it does not restrict how much a rewind removes. Custom stores can retain their `load`/`append` implementation; a session edit needs the corresponding `popLast` or `clear` capability.

`SummaryBufferThreadStore` writes snapshots under `"omega-summary-buffer-snapshot:" + summaryKeyPrefix + sessionId` in the raw store or a configured `summaryStore`. It rejects raw IDs starting with the reserved family. With no entry at the new key, it reads legacy snapshots at `summaryKeyPrefix + sessionId` in that store; the next summarization writes to the new key. Wrapper `clear` does not edit legacy keys, which another raw session can append to; when a legacy key holds snapshots, it writes a marker to skip legacy reads for the cleared session. See [optional legacy cleanup](../../docs/public-docs/how-to/memory/summarize-long-conversations.md#optional-cleanup-of-legacy-keys-and-session-ids) for verifying ownership before removing mixed entries.

## Scoped session state

Configure `sessionState: new InMemoryScopedSessionStateStore()` on `createOmega`,
`runAgent` or `OmegaRuntime` to give tools and runtime lifecycle callbacks an optional
`context.state` view. It is separate from memory recall and conversation/thread history;
none of those stores or their defaults change. With no store configured, the context has
neither a `state` view nor a `sessionState` property, and run output is unchanged.

The same view routes keys as follows:

| Key | Lifetime and identity |
| --- | --- |
| `count` | Committed state for this app, `orgId`, `workspaceId` and explicit `sessionId` |
| `user:theme` | Shared across sessions for the same app, `orgId`, `workspaceId` and `userId` |
| `app:language` | Shared across users, sessions and workspaces for the same app and `orgId` |
| `temp:scratch` | This invocation only; never written to the store |

Tools call `await state.get(key)`, `state.set(key, jsonValue)` and `state.delete(key)`.
Reads include this invocation's pending writes and deletions; another invocation cannot
see them until commit. Values are detached copies: mutating a returned object does not
write it back. Missing values read as `undefined`, distinct from stored JSON `null`.

```ts
import { createOmega, InMemoryScopedSessionStateStore, tool } from "@omega/core";

const countVisit = tool({
  name: "count_visit", description: "Count a visit in the current session.", inputSchema: {},
  async execute(_input, { state }) {
    if (!state) throw new Error("Configure sessionState before using count_visit.");
    const previous = await state.get("visits");
    const visits = typeof previous === "number" ? previous + 1 : 1;
    state.set("visits", visits);
    state.set("temp:last-action", "counted");
    return { visits };
  }
});

// providers and agents are the host's existing registered providers/agent definitions;
// the agent's tools list must include count_visit.
const app = createOmega({
  providers, agents, tools: [countVisit],
  sessionState: new InMemoryScopedSessionStateStore(),
  sessionStateAppId: "support"
});
const chat = app.session({ userId: "customer-1" });
await chat.run("Count this visit.");
await chat.run("Count another visit.");
```

Runtime callbacks such as `onModelResponse`, `onToolResult` and `onTurnCommitted` receive
the same `state` object as tools. Every runtime context also exposes it as `sessionState`.
Middleware **keeps its existing `context.state` Map** for private per-run bookkeeping;
use `context.sessionState` there for scoped values.

The runtime commits one buffered delta after the invocation completes normally, including
sandbox cleanup and terminal callbacks. If the final state commit rejects, the run rejects
and a published provisional verifier outcome is retracted exactly once (except cancellation,
which preserves the existing partial-stream behavior). Verifier settlement stays open until
persistence succeeds. Cancellation is checked before the final commit; once it succeeds,
late cancellation does not reject an already-persisted run. A rejected invocation commits
nothing. A host may explicitly `await context.state.flush()` to checkpoint a delta earlier;
that checkpoint survives a later failure, while subsequent unflushed writes do not. Temporary keys never
flush, and the view is closed at invocation end, including on failure. Ordinary tool errors
are still tool results, not rejected runs; to reject such a run, throw from a host middleware
or `onToolResult` callback. Each routed handoff hop is a separate runtime invocation, not
one transaction spanning the entire app run. App-level validation or persistence after the
runtime has returned is outside this state transaction.

`sessionStateAppId` defaults to a fresh id per runtime. Supply the same explicit app id when
reusing a store across runtimes that should share state; use different ids for different apps.
The host owns identity binding. State uses the run's checked `orgId` and `workspaceId` snapshot,
read once at entry by the same identity helper used for memory and tenancy. All persistent
scopes, including `app:`, are partitioned by organization: app-wide data must not cross tenant
boundaries on a shared runtime. User and session state are additionally partitioned by workspace;
`app:` deliberately remains shared across workspaces within an organization. Absent organization
and workspace ids each select their own partition, never a wildcard or a fallback to another tenant.
`user:` writes/deletes without a nonempty `userId`,
and session writes/deletes without an explicit nonempty `sessionId`, throw
`ScopedSessionStateError` with code `MISSING_IDENTITY`. `app.session()` supplies its generated
session id; a bare runtime run's fallback tracing id is not a persistent state identity.
Reads of a namespace with a missing identity return `undefined`, never global state.

Keys must be nonempty, at most 1,024 UTF-8 bytes after removing the prefix, and may not be
`__proto__` or `constructor`. Values must be JSON data: finite numbers, strings, booleans,
null, dense arrays and plain objects. Accessors, cycles, non-JSON values, reserved object
keys and nesting deeper than 64 levels are rejected. One encoded value is limited to
64 KiB of UTF-8 JSON. Identity and data reads ignore inherited fields.

`ScopedSessionStateStore` provides scope/identity-aware `get`, `set`, `delete` and atomic
`commit(delta)`. Custom stores must apply the same organization/workspace partitions to reads,
writes and deletes, and reject a failed commit without applying any of its entries. Stores
written for the earlier app/user/session-only identity must update their addressing; do not
fall back to unpartitioned entries for a tenant-scoped lookup. The in-memory implementation
validates the whole delta before applying it, keeps nothing after process exit and uses
last-commit-wins per key. There is no cross-invocation
read/modify/write lock, distributed transaction, journal replay or crash-resume guarantee;
serialize conflicting turns in the host if required. No JSON-file store is supplied.
Deterministic coverage is in [`src/scoped-session-state.test.ts`](src/scoped-session-state.test.ts).

## Runtime middleware

Pass a `middleware` list to `OmegaRuntime`, `createOmega` or `runAgent`. Each entry has a non-empty `name` and optional synchronous or asynchronous hooks. Returning `undefined` leaves the operation unchanged.

- `beforeAgent({ agentId, input, context })` runs once per admitted agent invocation. Return `{ output }` to answer without running the agent body: no sandbox creation, memory recall, model request, tool call or automatic conversation-memory write. The first supplied answer stops the remaining `beforeAgent` hooks. Empty strings and multipart answers are valid.
- `afterAgent({ agentId, input, output, context })` runs once when the body completes, or after a `beforeAgent` answer. Return `{ output }` to replace the answer. Every configured `afterAgent` hook runs in reverse list order, including on a short-circuit; each sees the previous replacement. A failed body skips this phase.

The order is input guardrails and contract checks → `beforeAgent` in list order → the existing model/tool loop (`beforeModel`/`beforeTool` in list order, `afterModel`/`afterTool` in reverse) → `afterAgent` in reverse → output guardrails, answer qualification and final publication/storage. An input-blocked or contract-rejected invocation never enters the agent callbacks. Model/tool hook semantics are unchanged.

Here `input` is the input-guardrail-checked user turn (`RunInput.input`), and `output` is answer content (`RunOutput.content`): a string or `ContentPart[]`, not an entire run record. An edit changes the returned answer and its assistant transcript message, not the run's identity, usage, tool results or handoff. Callback errors and invalid callback results reject the run with exactly `Agent lifecycle callback failed.`; the thrown value is not inspected, included as a cause or copied into the trace.

A `beforeAgent` answer goes through the same terminal adversarial-verification policy as a model answer, before `afterAgent`: an injected verifier is called and its normal verified/refuted/abstained receipt is retained. A short-circuit is finalization-only, so it never starts model repair turns; a rejection immediately applies the configured exhaustion policy (`fail_closed` throws `AdversarialVerificationExhaustedError`, while `deliver_refuted` delivers with the appropriate receipt). An explicit per-run `skipAdversarialVerify` still records the normal skip event. Because a short-circuit creates no sandbox, returning `{ output }` with any `completionContract` or an active `adversarialVerify.mode: "executed_spec"` fails at lifecycle entry with a `TypeError` naming that policy, before `afterAgent` or body work. Return `undefined` from `beforeAgent` to let the normal body satisfy those policies instead; they are never silently skipped.

Output guardrails check callback-supplied answers too. Both normal and short-circuit answers then receive receipt-based society answer qualification, including failures in restored history and normalized `receiptCarry`; the notice is prepended to the returned content and recorded in `metadata.societyAnswerQualification`. The transcript keeps the checked answer before this notice, as on the normal path. A short-circuit still makes no agent-model call, creates no sandbox and writes no automatic conversation memory; a configured injected verifier may do its own work. Neither model hook runs for a short-circuit.

If `afterAgent` changes the effective answer (including an in-place multipart edit), the runtime applies terminal adversarial verification again before publication or automatic conversation-memory storage, on both normal and short-circuit paths. This check is finalization-only: rejection immediately applies the configured exhaustion policy without model repair turns or callback reruns, and `metadata.adversarialVerification` records the replacement's own judgement. The original answer's decline/handoff markers cannot exempt replacement claims, and any sealed executed-verification acceptance is discarded before the fresh check. Configured completion-contract checks are re-evaluated against the replacement, and the receipt reports missing claimed files without another model turn or callback invocation. An unchanged answer keeps its original receipts; an explicit `skipAdversarialVerify` also skips replacement verification.

`context` is the existing middleware context, including identity and the per-invocation `state` map shared with model/tool hooks. `beforeAgent` sees turn 0; `afterAgent` sees the last model turn (0 for a short-circuit). Each invocation gets a fresh map. The seam is `OmegaRuntime.run`: top-level runs, routed handoff targets, workflow-team steps and delegated/society members each fire once with their own `agentId`, not once per model turn.

Agent callbacks follow the asynchronous invocation scope into nested core runs, including members that call `runAgent` with a fresh runtime. Ancestor agent callbacks precede the child's own callbacks; the same middleware object is not added again when a child reuses its parent's runtime. Only agent callbacks are inherited: model/tool middleware and call limits keep their existing runtime-local behavior. Concurrent independent run scopes do not share callbacks or state. Custom executors outside the core run path are not intercepted.

As with `afterModel`, `afterAgent` cannot retract live stream events already delivered to `onModelStreamEvent`; it changes the final answer the run keeps. Hosts that need withheld publication must use the existing output-check/verification hold. With no agent callbacks configured, the existing runtime behavior is unchanged.

## Workflow node callbacks

`beforeAgent`/`afterAgent` middleware covers runtime agent invocations only. To skip or replace any workflow step (agent, tool, `workflow`, `map`, a step inside a loop, or an agent or tool step that calls a remote member), pass `stepHooks.beforeNode` / `stepHooks.afterNode` to `app.runWorkflow`, `app.resumeWorkflow` or `AgentWorkflowRunner`. Child workflows inherit them.

```ts
const run = await app.runWorkflow(flow, input, {
  stepHooks: {
    // Skip the step: its agents and child runs never start, and successors get this output.
    beforeNode: (ctx) => ctx.node.id === "research" ? { output: { cached: true } } : undefined,
    // Replace a step's output after it ran.
    afterNode: (ctx, outcome) => ctx.node.id === "review" ? { output: { verdict: "APPROVED" } } : undefined
  }
});
```

`beforeNode` is asked once per step, before cache lookup and after a handoff-approval gate. It is not asked again by a retry, and the step's `timeoutMs` does not cover it. A supplied output is checkpointed like any step's output and journaled once; the step result carries `metadata.suppliedBy: "beforeNode"`, and a resume does not ask for that step again. A step resuming from its own wait or approval is not asked again either: its first decision stands, so the resume value or approval is used. A resume from a failed checkpoint re-runs the failed step and asks again, a new decision after the failure. `afterNode` does not run for a skipped or waiting step. The node cache keeps the step's own output, not the replacement. A throw from either hook, or an output that is not JSON (a function, a BigInt, a cycle), fails the step once with a `WorkflowStepHookError` (`hook`, `nodeId`; step metadata `failure: "step_hook_failed"`). The step is never retried, so its side effects are not repeated. Without these hooks nothing changes.

## Tool journal approval checkpoints

When a journaled run suspends in an approval handler, `onToolApprovalPending` receives the pending assistant turn with versioned journal occurrence counts in its message metadata. Persist the complete `{ index, messages }` value, including message metadata, and supply it as `pendingToolTurn` with the same journal run, epoch and tenant identity. The counts describe allocations before the pending turn: calls skipped by an earlier output-capped turn do not shift that turn's journal keys on resume. Each call array position has its own identity, even when a provider uses the same `ToolCall` object twice. The existing content/occurrence step-key format still ignores provider-generated call ids.

Approval checkpoints carry the counts before the turn (`omegaRuntimeToolJournalCheckpoint`), and every committed-turn snapshot passed to `onTurnCommitted` carries the counts after the turn (`omegaRuntimeToolJournalCommitted`) on its last message. Neither is added to the live provider transcript. A run that resumes from such history with the same journal continues numbering from them even after compaction or `freshStart`. History without the marker keeps history-based numbering, and a malformed marker is skipped (an earlier valid marker, or history-based numbering, is used). Persist message metadata for journaled runs: a host that drops it loses the marker. Without a journal, checkpoint formatting and execution behavior are unchanged. RC1 checkpoints without this metadata retain RC1's history-based occurrence numbering, including its known limitation after output-capped turns; the runtime does not infer skipped allocations from tool-result text. An unsupported or malformed journal checkpoint marker is rejected rather than treated as legacy.

For direct sequencer users, `RuntimeToolJournalSequencer.snapshotOccurrences()` returns detached fingerprint/count pairs. Its optional second constructor argument restores those counts before any calls in the first argument are consumed; the original one-argument constructor behavior is unchanged.

## Workflow entry breakpoints

`breakpoints: { before: ["input"] }` can pause before an entry node, not only between
steps. The run returns `waiting` with a breakpoint pause readable through
`workflowRunBreakpointPause(run)` and emits `workflow.waiting`, just like a mid-graph
breakpoint. Its initial `after_superstep` checkpoint has superstep `-1`, the supplied
input and shared-state defaults, no executed nodes, and all entry nodes as its next
frontier. Sibling entries pause together. Resume from that checkpoint with the same
breakpoints to execute the entries once at superstep `0` and continue normally.

For example, call `app.runWorkflow(flow, input, { breakpoints })` with the entry node
in `breakpoints.before`. Continue using `app.resumeWorkflow(flow, input, options)`,
where `options` carries the same `breakpoints`, `checkpoint: paused.checkpoints.at(-1)`,
`previousSteps: paused.steps`, and `previousCheckpoints: paused.checkpoints`.
The [entry-breakpoint tests](src/workflow-before-entry-breakpoint.test.ts) exercise
this pause-and-resume flow.

The runner's `onCheckpoint` callback persists the initial checkpoint according to its
`durability` mode before returning the pause. Without persistence, the checkpoint is
still available in memory; saving the run to `InMemoryWorkflowRunStore` exposes the
same pause. With no entry breakpoint, checkpoint and execution behavior are unchanged.
To inspect the last step's result before completion, set `breakpoints: { after: ["final"] }`.
The `after_superstep` checkpoint retains the completed step and its output. If no nodes
remain, `nextNodeIds` is empty; resuming returns the saved result without rerunning the
step. Unknown node ids are still rejected.

### Pausing inside a subgraph

Use the graph's qualified step id, for example `{ before: ["route:lookup"] }`,
where `route` is a workflow step and `lookup` is a node of its embedded workflow.
The child runner checks its own frontier. Before a child entry it saves superstep
`-1`; after a step, including the child's terminal step, it saves the completed
superstep. The parent returns
`waiting`: its latest checkpoint schedules the enclosing workflow step and keeps the
child checkpoint there. The pause names the qualified child steps but points to the
**parent** checkpoint. Continue the same durable parent run from that checkpoint:
completed steps are not replayed, and each scheduled child step runs once. For a
local `map` step the same qualified id applies to every item; each item keeps its
own checkpoint. A qualified id that also names a literal root step is ambiguous:
it is rejected at startup and does not fire if added during a run.

The same rule reaches any embedding depth: `{ after: ["outer:route:lookup"] }`
names node `lookup` of the workflow embedded by step `route`, itself a node of the
workflow embedded by root step `outer`. A map in a workflow, or a workflow in a
map item, is named the same way the graph view names it, without an item index.
A deep id is resolved level by level. At startup the root resolves the whole
qualified id against the declared graph and refuses it, as above, when two paths
produce it (a literal `route:lookup` node next to step `route`, or a root
workflow step `outer:route` whose own graph has a `lookup` node), when it reaches into a `stateless` child, or when no declared node
has it (`breakpoint_unknown_node`). Each runner then projects only its own direct
children: the root hands step `outer` the remainder `route:lookup`, and the child
runner for `outer` hands step `route` the id `lookup`, which that grandchild
checks against its own frontier. Every level keeps its own checkpoint inside the
enclosing step, as for a direct child: the grandchild saves the `-1` or completed
superstep, its parent waits with that checkpoint inside its `route` step, and the
root waits with a checkpoint that schedules `outer` and keeps the chain. The pause
names the fully qualified deep step and points to the root checkpoint. Continue
re-enters each level once from its saved checkpoint, and the paused step runs
once. Ids deeper than the nesting cap (16 levels, the depth core accepts a graph
at) are refused with `breakpoint_unknown_node`. A deep id added during a run is
never refused: it fires if it names a unique declared node at a level the run
reaches, and otherwise never fires. Breakpoints do not reach a child running in
another process.

A child breakpoint does not change the order of a parent superstep. If a sibling
has already finished, its result stays in the pending barrier; its state updates,
routing commands and parent `after` point take effect when the barrier commits in
declaration order. A sibling approval or reply is still actionable while the child
is stopped. On Continue the checkpoint identifies which results to reuse and in
what order; pass `previousSteps` to retain their full live results rather than
only the saved summaries.

## Workflow shared state channels

Declare `state` on an `AgentWorkflow` to accumulate Command updates across nodes and
supersteps, separately from the node-output map:

<!-- verified-by: packages/core/src/workflow-state-channels.test.ts -->
```ts
const state: NonNullable<AgentWorkflow["state"]> = {
  channels: {
    items: { reducer: "append", default: [] },
    count: { reducer: "sum", default: 0 },
    meta: { reducer: "merge", default: {} },
    latest: { reducer: "last" }
  }
};
// Pass it as defineWorkflow({ name, steps, state }), or set it on a hand-built AgentWorkflow.
// A node can update channels without choosing a destination. A tool step's tool declares returnsCommand: true:
const addItem = tool({
  name: "add_item",
  description: "Add an item.",
  inputSchema: { item: "string" },
  returnsCommand: true,
  execute: () => ({ omegaCommand: { update: { items: ["a"], count: 1 } } })
});
```

Channels accept the same five named reducers as [join reducers](#workflow-join-reducers):
`append` concatenates arrays, `sum` adds finite numbers, `merge` shallow-merges objects
with later values winning, `last` replaces the value (including `null`), and
[`messages`](#messages-reducer) merges JSON message arrays by id. Channels do not accept
callback reducers. Defaults must be JSON values compatible with the reducer. Without a
default, `append` and `messages` start at `[]`, `merge` at `{}` and `sum` at `0`; a `last`
channel is absent until written. Unknown reducers, non-JSON defaults and incompatible
defaults fail workflow validation before execution.

Only a top-level Command, or an agent node's declared `outputKey`, contributes. Every
own update key must name a declared channel; other node outputs do not implicitly write
channels. A command's keys commit
atomically. An undeclared key fails its step with `metadata.failure:
"state_channel_undeclared"`; a type mismatch or numeric overflow uses
`"state_channel_type_mismatch"`. Invalid writes are not retried automatically, and
successful siblings still reach the failed checkpoint. Errors do not include channel
names or values.

An agent node can declare `outputKey: "draft"` (`agentStep(id, agent, { outputKey })`,
with `defineWorkflow({ state })` declaring the channel). When the step succeeds, its
`content` is written to that channel: `last` takes the value, `append` adds one item,
and `messages` adds `{ id, role: "assistant", content }` with the agent run's id. The
step's node output is unchanged. Agent text never chooses a channel: an `omegaCommand`
inside an answer stays inert. A failed, guardrail-blocked or waiting step writes
nothing, and the write rides the same barrier contribution as a Command, so a
failed-step resume or a fork never applies it twice.

Validation refuses `outputKey` before any node starts, with a stable issue `code`: `output_key_not_agent` (another node
kind), `output_key_without_state`, `output_key_undeclared`, `output_key_reducer` (a
`merge` or `sum` channel) and `output_key_invalid` (an empty key). Without `outputKey`,
output and checkpoint JSON keep their existing shape.

Updates commit in **superstep order, then node declaration order**, never edge,
`entryNodeIds`, or completion order. Every sibling reads the same preceding-superstep
snapshot. Set `config.inputFrom: "state"` or `"state.count"` to read it, or interpolate
`{{state.items}}` in `config.input`. A later superstep sees the committed contributions.
The existing node output at `nodes.<id>` remains the command's update, not the aggregate.

In a state-declaring graph, `omegaCommand: { update: {...} }` follows the node's ordinary
conditional/fallback edges, evaluated against the update. Include `goto` to override
routing as usual; destination payloads and loop bounds retain their Command semantics.
An update-only Command must actually include an object `update`; an empty command or
an explicitly invalid `goto` is still rejected.

Every checkpoint stores a detached aggregate at `checkpoint.state.state`; all run
results, including waits and failures, expose it as `run.state`. JSON checkpoint resume
and forks restore that snapshot, without reapplying defaults or completed-node updates.
Editing a node output in a fork edits that output only, not the already committed
channel aggregate. A failed-step resume contributes only newly successful commands in
the resumed superstep. A state-declaring graph requires a checkpoint that already has
shared state; it does not silently initialize channels on a legacy checkpoint.

Without `workflow.state`, run output and checkpoint JSON retain their existing shape,
and Commands still require a destination. Shared channels are local to their graph;
child workflows do not write parent channels implicitly.

## Child workflow persistence

A `workflow` or `map` step's `config.persistence` (`subworkflowStep` / `mapStep` option
`persistence`) chooses how its child persists, like a LangGraph subgraph's `checkpointer`:

```ts
subworkflowStep("assistant", chatThread, { persistence: "per-thread" }); // its own thread per caller session
subworkflowStep("pay", payment, { persistence: "stateless", retry: { maxAttempts: 2 } }); // nothing kept
```

- `"per-invocation"` (default): unchanged. The child runs in the caller's `sessionId`, and its
  checkpoint is kept on the step so a resume or retry continues it.
- `"per-thread"`: the child runs in a session derived from the caller's `sessionId`, the parent
  workflow id and the step (`derivedChildSessionId`; each map item position gets its own), so its
  agents' session memory carries across parent runs that share the `sessionId`. Without a
  `sessionId` the step fails with `WorkflowChildPersistenceError` (`per_thread_needs_session`).
- `"stateless"`: no child checkpoint is kept on the step or sent to `onCheckpoint`, and a retry
  starts the child over. Validation refuses a `wait` or `approval` anywhere inside the child
  (issue `code: "stateless_child_pauses"`); an unknown value is `child_persistence_invalid`.
  A pause validation cannot see (a handoff requiring approval) fails the step, unretried, with
  `WorkflowChildPersistenceError` (`stateless_child_paused`).

### Reducer-backed fork state edits

`planWorkflowFork` also accepts an additive patch envelope. Existing `patch: [...]`
node-output operation arrays are unchanged; use `{ nodes?: [...], state?: [...] }`
when editing shared channels:

<!-- verified-by: packages/core/src/workflow-fork-state.test.ts -->
```ts
const plan = planWorkflowFork({
  source, workflow, checkpointId,
  patch: {
    state: [
      { channel: "items", update: ["edited"] },
      { channel: "count", update: 2 },
      { channel: "count", update: 3 }
    ]
  }
});
// Resume a NEW run with plan.input, plan.checkpoint, plan.previousSteps and
// plan.previousCheckpoints. inputFrom: "state" reads the reduced aggregate.
```

State operations are **contributions**, not replacements: they use the same
`reduceWorkflowState` helper as Command writes, in list order (including repeated
channels). The example adds five to the checkpoint's count. `last` replaces;
`append`, `merge`, `sum` and `messages` keep their ordinary reducer semantics.
Untargeted channels are preserved without invoking their reducers. Planning leaves
both the parent checkpoint and supplied updates untouched, and detaches the new
channel snapshot. No defaults or prior Command writes are applied again.

Any nonempty edit requires an `after_superstep` checkpoint; empty or absent edits
are a replay. A state-only fork preserves routing and has no `editedNodeIds`.
Mixed edits independently patch node outputs (and their routing) and channel state.
An unknown channel throws `WorkflowForkStateError` (a `WorkflowForkError`) with
`stateCode: "state_channel_undeclared"`; an incompatible update uses
`stateCode: "state_channel_type_mismatch"`. The existing wire category remains
`code: "patch_out_of_scope"`, with the specific failure in `details.failure`.
These preserve the normal state reducer's value-free errors and map to HTTP 422
in Studio without changing its error-code contract. A missing
shared snapshot is `checkpoint_not_forkable`, never an implicit initialization.

For in-process planning, `WorkflowForkWorkflow` additionally permits channel
callbacks with the existing `WorkflowReducerFn` signature: a list of the present
previous value and update, returning JSON. Inputs and results are detached by the
same reducer helper. This is a **planner-only code extension**: the normal runner's
workflow validation and JSON/Studio workflows still accept named channel reducers
only. Do not serialize callback declarations or pass them to the runner expecting
validation to accept them; this feature does not change that boundary.

Studio's thread state update maps keys declared in the current workflow's channels
to state contributions; other keys retain their node-output JSON Pointer `add`
mapping (including pointer escaping). The update still creates a new paused run;
Continue reads its reduced shared state. The fork protocol accepts both patch forms,
with at most 100 operations total. Optional patch fields are read without accepting
values injected into `Object.prototype`.

The published fork OpenAPI schema, conformance components and remote SDK's
`RemoteForkRequest` accept the same state patch envelope and legacy node-operation
arrays as core planning and the Studio protocol parser. The SDK exports
`RemoteForkPatch` and `RemoteForkStatePatchOperation` for typed envelope requests.
When applying state contributions, the planner reads the patch's `state` field, each
contribution's `channel` and `update`, and the checkpoint's saved aggregate as own data
properties. Resume requires the same data property for the saved aggregate. Neither
operation invokes a getter on these fields or on enumerable fields within a state value.
Each exact state substitution gets its own copy. If a node returns that aggregate,
its successor can read it through `nodes.<id>` without an inherited `toJSON` changing it.

## Workflow join reducers

A graph node can opt into declarative edge-input aggregation with a top-level
`reduce: { items: "append", count: "sum", meta: "merge", latest: "last", messages: "messages" }`.
This works on any node kind, including an `output` join; from the builder, any step's
options take `reduce`, as in `outputStep("final", { reduce: { items: "append" } })`. Named reducers are
JSON-serializable; code-defined workflows can also use synchronous `WorkflowReducerFn`
callbacks, which parsed or serialized workflows refuse. Workflow parsing and validation
reject unknown reducer names and non-object declarations.

Only matched non-loop incoming edges contribute, in their declaration order in
`workflow.edges`, never completion order or node-output map insertion order. Each
predecessor must output an object. The join receives an object containing only the
declared state keys:

- `append` concatenates arrays, preserving both predecessor and element order.
- `merge` shallow-merges objects; later predecessors replace conflicting properties.
- `sum` adds finite numbers without coercion; non-numbers and overflow are refused.
- `last` takes the last present value, including `null`.
- `messages` merges JSON message arrays by own string id, with in-place replacement and removal.

Missing keys do not contribute. With no contributions for a key, `append` and `messages`
yield `[]`, `merge` yields `{}`, and `sum` yields `0`; `last` omits that key. Type mismatches fail the
run with the fixed message `Workflow reducer type mismatch.` without exposing data.
Reduction is recomputed from checkpointed predecessor outputs on resume, so completed
branches are not rerun and reduced values are not accumulated a second time.

Explicit `config.inputFrom` and `config.input` mappings still take precedence.
With no matched non-loop predecessor, the existing default input behavior applies.
A reducer declaration replaces the default join input shape (including
`config.joinInput: "array"`); workflows without `reduce` keep their existing bare
single-parent output or `{ inputs: [...] }` multi-parent input unchanged.

### Messages reducer

Use `reduce: { messages: "messages" }` to combine predecessors returning
`{ messages: [...] }`. Each array element must be a JSON object; `role`, `content` and
other fields are preserved without coercion. Arrays are processed left-to-right:

- An object without an own `id` appends. No ids are generated.
- An own string `id` appends on first occurrence. A later message with that id replaces
  the **entire object in its existing position**, not just its content or selected fields.
- `{ id: "message-id", remove: true }` deletes that id and is not retained. `remove`
  must be an own field equal to `true`; removal requires a string id. Removing an
  unknown or already removed id is a no-op. A subsequent message with that id appends
  at the end, as a new occurrence.
- Empty string ids are valid. Inherited `id` and `remove` fields do not participate.
  Non-array inputs, non-object elements, non-string ids and non-JSON contents fail
  with the same fixed `Workflow reducer type mismatch.` error as other join reducers.

For example, `[{ id: "a", content: "old" }, { content: "note" }]` followed by
`[{ id: "a", content: "new" }]` becomes
`[{ id: "a", content: "new" }, { content: "note" }]`. A later
`[{ id: "a", remove: true }]` leaves only `[{ content: "note" }]`.

The same reducer is valid in `state.channels`, for example
`messages: { reducer: "messages", default: [] }`. Channel defaults and Command updates
use these same rules, but updates follow the channel's superstep/node declaration
order rather than a join's incoming-edge order. Channel mismatches retain the existing
`state_channel_type_mismatch` failure. This is a JSON-only reducer: it does not construct
framework message classes, convert strings or tuples, or accept callback reducers in channels.

## Human feedback inside workflow loops

A direct `wait` node can pause on every pass of a single, non-nested loop, for example between a writer's draft and a critic's review. The waiting state and the wait's eventual output expose a pass-qualified `resumeKey`: `<resumeKey>#pass<N>`, or `<nodeId>#pass<N>` when the node has no configured `resumeKey`. Passes start at 1. A wait configured with `resumeKey: "editor-feedback"` first asks for `editor-feedback#pass1`, then `editor-feedback#pass2` on the next pass.

Supply the answer in `metadata.workflowResumes` under the exact key exposed by that waiting state, and resume from the latest checkpoint. Neither the unqualified configured key nor the node id is accepted for a loop wait. An answer under `editor-feedback#pass1` never answers pass 2. The pass comes from the checkpoint's `state.loops`, so persisting the complete checkpoint and resuming it in a fresh process keeps the same key; no process-local counter is needed. A wait's `value` can be referenced by downstream nodes as usual, such as `{{nodes.feedback.value}}`.

Each pass starts its own `expiresAfterMs` deadline when it first waits. An unanswered resume within that pass keeps the recorded deadline, and an explicit answer still wins over expiry. Waits outside loops keep their existing unqualified key and node-id fallback behavior.

In a graph containing loop waits, the suffix `#pass<N>` (a positive integer pass number) is reserved for generated wait keys; with loop approvals, for generated approval ids (the two namespaces stay separate). Validation rejects node ids or configured `resumeKey` (or `approvalId`) values ending in that suffix, as well as ordinary keys equal to a generated child key such as `feedback/ask#pass1`, including keys on ordinary waits before or after the loop, so one answer cannot satisfy both an ordinary wait and a loop pass. Configured keys are checked after trimming, as they are when read. Graphs without loop waits keep their existing key namespace.

If a checkpointed loop wait is already on pass 2, lowering that loop's `maxPasses` to 1 makes `resume` throw a clear error before any node runs. Restore the ceiling to at least the checkpointed waiting pass before resuming; the pending answer key and expiry are never relabeled to an earlier pass. Loops that are not waiting retain their existing behavior when a ceiling is lowered: the in-flight pass finishes under the new ceiling.

An `approval` node in a single, non-nested loop works the same way in `metadata.workflowApprovals`: it parks under `<approvalId or nodeId>#pass<N>`, and pass 1's decision never approves pass 2. Each pass's step output records its own `approvalId` and `approvedBy`.

A `workflow` or `map` step in such a loop can hold waits and approvals in its child workflow. The child keeps its own keys; the parent lifts each one as `<step>/<key>#pass<N>` (`<step>[<item>]/<key>#pass<N>` for a map item), and answers under any other key, including the unqualified `<step>/<key>`, never reach the child. A new pass runs the child afresh.

```ts
const review: AgentWorkflow = {
  id: "review-loop", name: "Review loop", entryNodeIds: ["brief"],
  nodes: [
    { id: "brief", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "writer" } },
    { id: "feedback", kind: "workflow", config: { workflow: { id: "ask", name: "Ask", nodes: [{ id: "ask", kind: "wait" }], edges: [] } } },
    { id: "review", kind: "agent", config: { agentId: "critic" } }
  ],
  edges: [
    { id: "brief-draft", source: "brief", target: "draft" },
    { id: "draft-feedback", source: "draft", target: "feedback" },
    { id: "feedback-review", source: "feedback", target: "review" },
    { id: "revise", source: "review", target: "draft", loop: { until: { path: "output.content", equals: "APPROVED" }, maxPasses: 3 } }
  ]
};
const first = await runner.run(review, { input: "Announce loops" });              // waiting: resumeKey "feedback/ask#pass1"
const second = await runner.resume(review, { input: "Announce loops", metadata: { workflowResumes: { "feedback/ask#pass1": "Sharper" } } },
  { checkpoint: first.checkpoints.at(-1)! });                                      // waiting: "feedback/ask#pass2"
```

Still rejected, each with an error naming the step and the key it would read: any wait or approval in either body of nested loops (including one inside a child workflow's own loop when that child runs in a loop), and approval-gated handoffs into a loop body or inside a child workflow in one, whose approval is kept by the edge's id. Loops without decisions retain their existing behavior, including nested loops.

## Cross-thread JSON store

`WorkflowStore` is a narrow namespace/key JSON contract for functional workflows and agent tools, separate from ranked agent memory and durable task journals. `InMemoryWorkflowStore` implements it without a provider or a new dependency. Share the same host store across runs to share data within an organization/workspace, independently of thread or session ids.

```ts
import { entrypoint, task, getWorkflowContext, InMemoryWorkflowStore } from "@omega/core";

const store = new InMemoryWorkflowStore();
const savePreference = task("save-preference", async (color: string) => {
  const scoped = getWorkflowContext()!.store!;
  await scoped.put(["preferences", "user-1"], "color", { color });
  return (await scoped.get(["preferences", "user-1"], "color"))!.value;
});
const preferences = entrypoint({ name: "preferences", store }, (color: string) => savePreference(color));
await preferences.invoke("blue", { threadId: "thread-1", orgId: "org-1", workspaceId: "workspace-1" });
```

The entrypoint callback also receives `context.store`. Nested tasks use `getWorkflowContext()` without changing their argument lists; it returns `undefined` outside an entrypoint. Completed tasks replay their journaled result and do not repeat store writes. With a store configured, journal replay is partitioned by the checked organization/workspace as well as thread id, so two tenants cannot reuse each other's task results.

For agent tools, configure `new OmegaRuntime({ store, ...otherRuntimeOptions })` and supply `orgId` and `workspaceId` in each `runtime.run` input. The tool's `ToolExecutionContext.store` is bound once to the run's checked identity. A functional run and an agent run with the same host store and ids see the same records. Without configuration, neither functional nor agent tool contexts have a `store` property.

### Operations and bounds

- `put(namespace, key, value)` atomically upserts; `get(namespace, key)` returns `{ namespace, key, value, createdAt, updatedAt }` or `undefined`. `delete(namespace, key)` is idempotent. Upsert preserves `createdAt` and strictly advances `updatedAt` in the in-memory implementation.
- `search(namespacePrefix, { filter?, limit?, offset? })` matches whole namespace components, not path or text prefixes. Every filter field must match a stored top-level field exactly, including JSON type and nested structural equality; object key order does not matter, array order does. Results are newest-updated first. There are no query operators or semantic ranking.
- `listNamespaces({ prefix?, suffix?, maxDepth?, limit?, offset? })` matches full tuples before truncation to `maxDepth`, then deduplicates, sorts lexicographically by component and paginates. Depth zero returns the root tuple when any namespace matches. Empty prefixes/suffixes match all namespaces visible to the view.
- Namespace parts and keys must be non-empty strings without NUL, at most 256 UTF-8 bytes each. Raw stores accept at most 64 namespace components; run-bound views reserve one and accept 63. Empty tuples address the root. Components such as `..` are literal data, not navigation.
- Values must be JSON objects: plain or null-prototype records with finite JSON values, dense arrays and enumerable data properties. Cycles, non-JSON values, accessors, symbols, values over 64 KiB of encoded JSON and nesting deeper than 64 levels are rejected before a write. Inputs and returned values/namespaces are deep copies.
- Pages use non-negative safe integers, with a maximum limit of 1000; search defaults to 10, namespace listing to 100, and offset to zero. `maxDepth` is bounded by the namespace depth limit.

### Tenancy and current limits

Both `orgId` and `workspaceId` are required and validated when a store is configured; missing or invalid ids reject the run before user code or tools execute. The host must authenticate and authorize these ids. They are not model input. Run-bound views close over a leading partition, hide it from returned namespaces and cannot get, delete, search or list another partition. `bindWorkflowStore` is the same host-only binding helper used by the runtime. Keep the unpartitioned host store private; it is an administrative interface, not a tool capability. Users within the same organization/workspace intentionally share that partition; use application namespaces or additional host authorization when user isolation is needed.

The in-memory implementation is process-local, has no persistence or eviction, and scans retained records for search/list. It is not a transaction or a distributed lock. `SqliteWorkflowStore` is the durable store: `new SqliteWorkflowStore({ path: "workflow-store.db" })` keeps items across restarts in one SQLite file (Node's `node:sqlite`, one process per file, `close()` when done). It follows the same rules as the in-memory store. Search and namespace listing read the live rows and filter them in memory, so it suits thousands of items, not millions.

| Option or method | What it does |
| --- | --- |
| `put(namespace, key, value, { ttlSeconds })` | Item lives `ttlSeconds` (above 0) after this write. `null` means no expiry. Writing again starts the time again |
| `defaultTtlSeconds` (store option) | The lifetime of an item whose `put` gives no `ttlSeconds`. Absent: no expiry |
| `now` (store option) | The clock in milliseconds, for tests. Default `Date.now` |
| `sweep()` | Deletes the expired items and returns how many. Expired items are never returned by `get`, `search` or `listNamespaces`, but stay stored until a sweep, so call it on a timer |
| `delete(namespace, key)` | Removes the row. The database overwrites freed content, so no copy stays in the file |

Both stores take `ttlSeconds`, `defaultTtlSeconds`, `now` and `sweep()`. Reading does not extend an item's life. A run-bound `store` passes `ttlSeconds` through. Otherwise supply a conforming durable `WorkflowStore` for production persistence. An adapter over the existing `@omega/memory` `MemoryStore` is a follow-up: that interface assigns ids on `put` and has no atomic namespace/key upsert, so list/put/delete emulation could duplicate keys or lose writes across adapter instances. This change does not alter `packages/memory`. Graph `toolStep` injection through `workflow.ts` is also a follow-up; current injection covers functional entrypoints/tasks and the agent runtime tool loop.

For the existing Python adapter to the authenticated agent-server store, see [Use Omega memory as a LangGraph store](../../docs/public-docs/how-to/memory/use-omega-as-a-langgraph-store.md). That server-backed adapter is a separate integration; this section describes the local TypeScript runtime contract, not a replacement for its walkthrough.

## A2A client

`A2AHttpClient` normalizes v1 `securityRequirements` and nested security-scheme variants into the same auth profile as legacy cards. Set `authPolicy: "enforce"` to refuse unmet declarations locally; provide bearer or header API-key credentials through client or per-call headers (resolved by the host, not embedded in cards). OAuth2 and OpenID Connect use bearer headers; mTLS cannot be verified at the header layer, and unknown schemes fail closed under enforcement. V1 signature enforcement remains unsupported and is explicitly refused. Streaming sends and task subscriptions require an available card to advertise `capabilities.streaming: true`; false or absent capabilities produce `A2AClientError` before RPC dispatch. Legacy direct-URL calls without a card keep their existing behavior. Network-discovered cards honor HTTP `Cache-Control: max-age` (300 seconds when absent); `no-cache` revalidates every use and `no-store` retains neither card nor validators. After expiry, ETag/Last-Modified validators are sent as `If-None-Match`/`If-Modified-Since`: 304 retains the card and refreshes freshness, while 200 replaces it. V1 `cardCacheTtlMs` optionally caps server freshness (zero disables retention); explicitly supplied static cards never refetch.

For incremental delivery, iterate `client.streamEvents(method, params, options)` with native JSON-RPC parameters: use `"message/stream"` or `"tasks/resubscribe"` for legacy peers, and `"SendStreamingMessage"` or `"SubscribeToTask"` for v1 peers. For example, `for await (const frame of client.streamEvents("SubscribeToTask", { id: taskId }, { signal })) { /* consume frame */ }`. Legacy results retain their task/status-update/artifact-update/message shape; v1 results retain the validated `task`/`statusUpdate`/`artifactUpdate`/`message` union. Frames arrive in order without collecting the whole response and are masked against held secrets and dispatched credentials before delivery. Iteration lazily uses the same discovery, auth and streaming preflight, protocol validation and response-byte budget as the corresponding client path; `timeoutMs` bounds the whole operation (a per-call value can shorten the client deadline). Breaking the loop or calling the iterator's `return()` aborts transport and cancels/releases the body, including an outstanding read. A configured trace sink receives the existing interaction-event mappings before each frame is yielded, without replaying delegation or unchanged messages from repeated snapshots. These live traces describe each observed snapshot, whereas `streamMessage` and `resubscribeTask` retain their unchanged collected results and final-snapshot tracing; the aggregate traces can therefore differ. The harness tool context has no intermediate progress channel, so its remote A2A tool remains final-result-only.

### Remote A2A agent as a specialist

`remoteA2aAgent({ id, name?, description?, client | clientOptions, requestOptions? })` returns an `AgentSpec` that a remote A2A v1 peer answers (a blocking `SendMessage` per run, through `A2AHttpClient` or any `{ requestV1 }` client that also takes `GetTask` and `CancelTask`). Register it like any agent and the same id works as a handoff target, a workflow agent node and a `defineTeam` member. A conversation (same agent, `sessionId` and tenant ids) keeps the remote `contextId` across turns, and an `INPUT_REQUIRED`/`AUTH_REQUIRED` task is continued by the next turn; a run without a `sessionId` starts a fresh context. `requestOptions` is read per call, so auth headers stay host-held and never reach the spec, output or trace. The answer is `content`: one string when the peer sends text and data parts only (data as its JSON, a sole Omega `{ output }` part as the output's JSON), otherwise content parts, with an inline `raw` file as an image, audio, video or file part and a file by URL as a text line that names it without fetching it; and `metadata.remoteA2a` (also on the `run.finished` trace event, with `handoffFrom` lineage) holds `{ taskId, contextId, state }`. A failed, rejected or canceled task throws. A `SUBMITTED` or `WORKING` task is followed with `GetTask` (waits from 250 ms, doubling to 5 s) to completion or to `INPUT_REQUIRED`/`AUTH_REQUIRED`, within the client `timeoutMs` (default 120000 ms, or a shorter `requestOptions` value); past that the run fails. When the run's signal aborts after the remote task id is known, the run sends one `CancelTask` for that task on its own 5 s deadline, ignores its failure, and rejects with the abort reason. A blocked or supplied turn sends no `GetTask` or `CancelTask`. A remote run passes the host's agent `middleware` (`beforeAgent` may answer instead of the peer, `afterAgent` sees its answer) and the spec's declared guardrails, also on a spread copy: an input block never calls the peer, an output block replaces its answer. It sends text parts as `{ text }` and inline base64 media as `{ raw, mediaType, filename }`; a part by URL or provider file reference or an event part is refused with a `TypeError` naming its index, and a mixed turn of more than 32 parts with a `TypeError`, before any call, and a run with a `completionContract` is refused, since it cannot check a peer's work. Under the runtime's adversarial verifier a remote run is not verified: it records `model.adversarial_verify.skipped` with reason `remote_agent` (`run_option` with `skipAdversarialVerify`) and runs, so a remote specialist still works as a handoff target, workflow node or team member in a verified app. The run's `traceId` and `runId` stay in the local trace; `A2AHttpClient` sends a W3C `traceparent` only while a tool call's trace context is active, as for any A2A call. A failed run's `run.failed` event masks `requestOptions` header values. An inline workflow spec replaces its registered remote only when it carries the remote's `metadata.remoteAgent` marker (as a `defineTeam` copy does).

```ts
const app = createOmega({
  providers: [model],
  agents: [
    agent({ id: "triage", name: "Triage", instructions: "Route.", model: model.id, handoffs: ["research"] }),
    remoteA2aAgent({ id: "research", clientOptions: { agentCardUrl: "https://peer.example/.well-known/agent-card.json" },
      requestOptions: () => ({ headers: { Authorization: `Bearer ${process.env.PEER_TOKEN}` } }) })
  ]
});
const output = await app.run("triage", "Find prior art.", { maxHandoffs: 1, sessionId: "chat-1" }); // output.agentId === "research"
```

## Functional API

`entrypoint({ name, journal? }, fn)` wraps ordinary code in a replayable invocation.
Inside it, `task(name, fn)` journals each successful JSON result by task name and
call order; another invoke with the same entrypoint name and `threadId` replays
completed tasks rather than rerunning them. Nested task calls have their own replay
scope. The entrypoint body itself runs again, so put side effects in tasks and keep
names, call order, inputs and control flow stable when replaying. Invoke each
entrypoint/thread pair sequentially, not concurrently.

The default journal is in memory. Supply `FileOmegaDurableTaskJournalStore`,
`SqliteOmegaDurableTaskJournalStore`, or another `OmegaDurableTaskJournalStore` for
restart persistence. Successful invoke results remain the callback's original value,
without a new result envelope; entrypoint results need not be JSON, but task results do.

### Durable callsite interrupts

Call synchronous `interrupt(payload)` inside an entrypoint or task to request a JSON
answer. The first call unwinds execution, persists a pending interrupt, and makes
`invoke` return `{ status: "suspended", interrupts: [{ id, payload }] }` instead of a
normal result. No code after that call runs. Suspension is not a task failure:
completed siblings and nested tasks retain their succeeded records. An interrupted
task has an unfinished attempt, not a failed attempt. Already-started parallel tasks
and their journal writes must settle before the suspended outcome is returned. An
independent sibling that succeeds is saved once and replayed on resume, even when
its callback or succeeded-record save finishes after another task interrupts.
A task journal-write failure rejects `invoke` with that error instead of offering a
resumable suspension, including failures handled by application code or settled
before draining began. Handled ordinary callback errors do not suppress suspension.

<!-- verified-by: packages/core/src/functional-interrupt.test.ts -->
```ts
import {
  entrypoint, task, interrupt, isFunctionalSuspended,
  FileOmegaDurableTaskJournalStore
} from "@omega/core";

const prepare = task("prepare", (text: string) => text.trim());
const review = entrypoint({
  name: "review",
  journal: new FileOmegaDurableTaskJournalStore(".omega/review-journal.json")
}, async (text: string) => {
  const draft = await prepare(text);
  const answer = interrupt({ question: "Publish this draft?", draft });
  return { draft, answer };
});

const first = await review.invoke("Draft", { threadId: "review-1" });
if (isFunctionalSuspended(first)) {
  const id = first.interrupts[0]!.id;
  const resumed = await review.invoke("Draft", {
    threadId: "review-1", resume: { [id]: "yes" }
  });
  // prepare replays; the same interrupt() call returns "yes".
}
```

`FunctionalInvokeResult<Result>` is `Result | FunctionalSuspended`; use the exported
`isFunctionalSuspended` guard to narrow it. A scalar or array `resume` answers the
sole pending interrupt, for example `{ threadId, resume: "yes" }`. With multiple
pending interrupts, supply an id-keyed map; a partial map leaves the other interrupts
pending. Plain objects are always interpreted as id maps, so an **object-valued
answer** must be nested under its id: `resume: { [id]: { approved: true } }`.
`null`, `false`, `0`, empty strings and arrays are valid answers. Omitting `resume`
replays persisted answers and leaves unanswered callsites suspended.

Each id derives from the entrypoint name, replay domain, checked thread/tenant
identity, task replay identity and per-scope interrupt call order. Store-enabled
invocations use the checked `orgId`, `workspaceId` and `threadId`; unscoped
invocations use a separate domain, even when their `threadId` equals the encoded
store-scoped epoch. This also separates root callsites outside tasks. Persisted
records must match the invocation's domain and identity before their pending
payloads or answers can be used. Older interrupt records without this metadata
are not imported: invoke without `resume` to obtain a new suspension and answer
its new ids. Existing completed activity records retain their replay behavior.

Multiple interrupts in one scope suspend and resume in order; answering one does
not answer the next. Payloads, incoming answers and replayed answers are validated
and deep-copied JSON snapshots. Non-JSON data throws `TypeError` before that data is
written. A new instance using the same journal can resume without process-local state.

`FunctionalInterruptError.code` is `no_pending_interrupt` for a resume with nothing
pending, `unknown_interrupt` for an empty map or unknown/nonpending id, and
`ambiguous_resume` for a non-map answer with several pending interrupts. These
checks happen before the body replays or answers are written. `outside_entrypoint`
rejects an interrupt called outside active functional code. **Do not catch
interrupts; catching them is unsupported**, as in LangGraph. This includes the
rejection of an awaited sibling task promise, not just a task's own `interrupt()`
call. If you must catch ordinary errors around awaited tasks, always rethrow when
`isFunctionalInterrupt(error)` is true.

The runtime prevents fallback success for a task's own interrupt and makes a
best-effort attempt to detect swallowed rejections from direct awaits of task
promises only. This is not a guarantee for arbitrary promise chains: native
`Promise.resolve(task())`, `Promise.all(...)` or `Promise.race(...)` created in the
entrypoint, outside the receiving task's context, can erase recipient tracking.
If the receiving task swallows that rejection, it can journal a fallback as
success and permanently skip its later interrupt on resume. Do not rely on this
detection; rethrow interrupt control flow even through native promise wrappers.
Independent successful siblings still retain their results.

Use the exported guard before handling ordinary errors:

```ts
import { interrupt, isFunctionalInterrupt, task } from "@omega/core";

const reviewTask = task("review", () => interrupt("Approve?"));
const guardedReview = task("guarded-review", async () => {
  try {
    return await reviewTask();
  } catch (error) {
    if (isFunctionalInterrupt(error)) throw error;
    return "ordinary-error fallback";
  }
});
```

The guard distinguishes interrupt control flow from `FunctionalInterruptError`
contract errors and ordinary exceptions. Ordinary task exceptions still follow
the existing failure and next-invoke retry behavior.

Cancellation still rejects with the signal's abort reason at invocation, task and
interrupt boundaries, including cached answers. Persistence is awaited before a
suspended outcome returns. An abort during a write can leave a durable pending
interrupt or answer; replay with a fresh signal uses that saved state. An already
running task must still handle its own signal.

This is the functional counterpart of graph human-input nodes, not a replacement
for them. Graph `wait`/approval nodes remain explicitly declared graph steps resumed
through their checkpoint/metadata protocols. A functional interrupt neither creates
a graph node nor automatically grants a tool or graph approval.

Inside a graph, the tool of a workflow tool step pauses mid-call with
`workflowInterrupt(payload)`: the step waits under `<step id>:interrupt:<n>`, and
the resume that answers that key in `metadata.workflowResumes` runs the tool again,
where the call returns the answer. See "Pause inside a tool step" in
`docs/public-docs/orchestration/workflows.md`.

## Tracing application work

`withCustomSpan` is available from `@omega/core`. Call it inside an agent tool or another callback executed during an agent run; it records through that run's existing `TraceSink`, so the same in-memory/file/OTLP pipeline receives it.

```ts
import { withCustomSpan } from "@omega/core";

// Inside a tool's execute callback:
const result = await withCustomSpan("lookup", { source: "catalog" }, async () => {
  return withCustomSpan("decode", async () => ({ count: 2 }));
});
```

The parent is the active tool span, custom span, or agent run root. Async-local scoping keeps concurrent branches and runs separate. Await child work: detached work cannot append spans after its enclosing scope closes. Outside an active agent run, the callback still runs normally but **no span is recorded** (including standalone workflow tool steps with no agent-run recorder). This API does not create a new run or change outbound W3C propagation, which remains scoped to the tool call.

Each completed operation emits one `span.custom` event with `name`, `parentSpanId`, ISO `startTime`/`endTime`, monotonic `durationMs`, `OK`/`ERROR` status and `attributes`. OTel maps it to a timed `INTERNAL` span. The callback's value is returned unchanged; a thrown value is rethrown unchanged after recording `ERROR`, without recording exception messages or stacks. Sink failures cannot replace the callback's result. Runs that do not open custom spans emit no extra events or fields.

Attributes are snapshotted before the callback and restricted to own JSON fields. Span names, attribute keys and attribute values get the same value-based redaction as the rest of tracing (secret-name, secret-text and registered-known-value masking), plus structural JSON handling. JSON-looking text is sanitized recursively, including JSON encoded inside decoded string leaves or keys. Text starting with a percent-encoded `{` or `[` (`%7B`/`%5B`, case-insensitive) is URL-decoded and structurally sanitized; the output is sanitized JSON in decoded form. Malformed JSON at any layer, malformed percent encoding, or exhaustion of the shared depth/byte/decode budget withholds the whole top-level text as `[redacted]`, not a partially sanitized envelope.

Custom spans also match standard and URL-safe base64 spellings of known secret values, padded or unpadded, using a local spelling list; the shared tracing spelling generator is unchanged. This does **not** decode arbitrary base64 documents, including documents that embed a known value. Arbitrary encodings of **unregistered** credentials (base64 blobs, compression, encryption) are outside value-based redaction, just as in every other trace path. **Do not put raw credentials in span names or attributes.**

Names and attribute keys are capped at 128 characters; string values at 1024 after masking. Containers keep at most 32 fields/items, nesting at most four levels, and the whole snapshot at most 256 visited values and 16,384 serialized characters. Cycles, functions, non-finite numbers and serialization hooks are omitted. Input strings over 16,384 characters are withheld rather than partially exposing a credential; an unreadable/oversized snapshot is replaced with empty attributes. `toOpenTelemetryGenAIExport` retains its default attribute allowlist for custom fields; explicitly allow safe custom keys with `eventDataAllowlist` (or use `"all"` only when appropriate). Span names are not filtered by that allowlist. `toOpenTelemetryGenAISpans` defaults to all masked custom attributes.

### Failure-isolated trace sinks

`new CompositeTraceSink([store, exporter, anotherSink])` delivers each event to every child even if an earlier child's `record` throws synchronously or rejects. Observability failures do not fail agent execution. Successful deliveries remain awaited, children are called in array order, and overlapping `record` calls are queued in invocation order so each child sees the same event order. The original event is forwarded unchanged.

Read `composite.failureCount` for the lifetime count of failed child deliveries (saturating at `Number.MAX_SAFE_INTEGER`). It is value-free: no event payload, exception text, credential, sink name or endpoint is logged or retained in the diagnostic. The composite still exposes `list` only when a child supports it, reading from the first such child; read failures still reject the reader. No retries or timeout are added: a sink that never settles still blocks the awaited delivery. A sink must not await a recursive `record` on the same composite.

## Conversation eval cases

An eval case accepts either the existing `input` or a non-empty ordered `turns` array, never both. Each turn has its own `input` (text or content parts) and optional string `expectedOutput`. `evalSuite` also accepts this conversation shorthand and serializes JSON turn inputs, just as it does for single inputs:

<!-- verified-by: packages/core/src/eval-conversation-cases.test.ts -->
```ts
import { evalSuite } from "@omega/core";

const suite = evalSuite({
  name: "Conversation regression",
  judges: [{ kind: "output.exact" }],
  cases: [{
    id: "remember-the-answer",
    turns: [
      { input: "Say amber.", expectedOutput: "amber" },
      { input: "Repeat your previous answer.", expectedOutput: "amber" },
      { input: "Repeat it once more.", expectedOutput: "amber" }
    ]
  }]
});
// await app.evaluate(suite), or new EvalRunner({ runtime, agent }).runSuite(suite)
```

The runner executes all turns within one case/session. The next run receives the **actual** preceding `RunOutput.messages` through `input.history`, including tool calls, tool replies and structured content. Only the leading runtime-generated system message is removed because the runtime builds that message anew; in-conversation system messages are retained. References are never substituted into history or sent to the agent. This works with `memory: false` and does not depend on memory recall or a thread store. `SimulationRunner` uses the same transcript executor. Each case and each repeat owns a separate transcript, including when cases run concurrently; a repeated case's turns remain sequential.

Scripted `SimulationRunner.runScenario` scenarios keep their turns independent by default (each run receives only its own input, so a guarded turn never reaches a later agent request). Set `transcript: "replay"` on the scenario to run its scripted turns as one conversation with the same transcript replay as eval conversation cases.

Every turn runs the suite judges followed by the case judges. A turn's `expectedOutput` replaces the expected text for `output.exact` and `output.contains` (including `all`/`any` settings); judge weights, thresholds and required flags remain in effect. Other judge parameters, including regex patterns and tool checks, are unchanged. Without a per-turn reference, judges use their configured parameters. An `expectedOutput` alone does not add a judge: explicitly select an output judge as above. Judge-free conversations, like single-input smoke cases, score 1.

Conversation results add `caseResults[i].turnResults`, with one-based `turn`, input/reference, actual output, run/trace ids and judge scores for every turn. A case passes only when **all turns pass**, and its score is the arithmetic mean of their weighted scores. A failed judge does not stop later turns. A thrown run becomes a failed turn with score 0; later turns retain only the previously successful safe history, omitting the failed turn's input and unavailable partial transcript without fabricating an assistant answer. Invalid case/turn shapes are rejected for the whole suite before any run. Turn input/reference fields must be own properties, not inherited defaults.

For compatibility with single-run consumers, a conversation's top-level `input` is its first input; top-level output, ids, trace, error and judge results represent the first turn whose run threw, else the first failing turn, or the last turn if all pass. So a conversation with a thrown turn carries that turn's `error`, and `omega eval` reads the case as errored. Use `turnResults` for the complete evidence. `summarizeEvalSuiteResult` includes per-turn summaries under `turns`, and the single `eval.case.finished` event includes per-turn scores and ids. Single-input results, finished records and summaries do not gain conversation fields. With repeats, inspect each sample's `turnResults`; the existing representative-sample and repeat-score rules still apply.

**Limits:** per-turn expected tool trajectories, including argument-aware matching, remain a follow-up; there is no supported `expectedToolTrajectory` field. The existing `tool.trajectory` judge is unchanged and reads assistant tool calls from the returned transcript, which can include earlier turns; this port does not add turn-local trajectory matching. Existing tool-result judges still score each turn's own tool results. Conversation history does not disable runtime context limits or an explicitly configured compaction policy; the executor forwards the returned transcript, not an external archive of pre-compaction messages.

## Build and test

After the initial workspace build described above, run these package checks from the repository root:

```sh
pnpm --filter @omega/core typecheck
pnpm --filter @omega/core build
pnpm --filter @omega/core test
```

Tests are Vitest unit and contract tests next to the source. Provider-backed or remote-service behavior is tested through the owning adapter or client package.

## Security and configuration

Keep credentials and environment-specific policy out of framework objects and source. Callers provide authority, storage and transport boundaries; Core does not make a deployment secure by itself. The environment variables Core reads are listed in the [environment variables reference](../../docs/public-docs/reference/env.md).

The governed runtime (`src/harness-os/`) enables realtime by default and persists room state under `rootDir` when provided. A host that uses remote realtime can explicitly set `planes.realtime: false`: Core then creates no local realtime provider or store, reports the plane as unavailable, and rejects room reads and mutations with `HarnessOsError` code `plane_disabled`. Do not supply realtime storage options with a disabled plane. Process, memory and promotion planes remain required.

Managed agent-loop hosts can supply `resolveSkills(spec, context)` for the exact revisions named by `spec.allowedSkills`. The host checks tenant/workspace authority and revision availability on each drive; missing or invalid selections fail before inference. Skills contribute instructions through the runtime registry and never install tools, memory seeds, or sandbox permissions. Nested members inherit the selected skills with their existing narrower tool set. See [managed executor options](../../docs/public-docs/components/events-and-hooks.md#agentloopexecutoroptions).

Managed task failures may include `admissionRefusal`: `{ httpStatus, type, code, capScope, capRef, capKind, policyRevision }`. It preserves a gateway's typed admission decision and value-free policy identity in both the terminal task result and the managed `run.failed` observation. Only recognized status/type/code combinations with a complete identity qualify; messages are never parsed for identity. `failureCode` and `failureReason` keep their existing behavior. Legacy refusals (including those with monetary amounts), malformed identities and unrelated errors do not gain this field. Observation identity strings pass through `redactActivityPayload`, which masks secret-named fields and text spans detected by `scanSecretsAndPii`. Provider transports use the response already received and do not resolve credentials again to recover the identity. This includes Messages refusals with HTTP 503, `overloaded_error` and `budget_state_unavailable`, or HTTP 402, `api_error` and either `call_cap_unenforceable` or `agent_budget_exhausted`; the complete value-free identity is still required.

## Reference Docker machine provisioner

`provisioners/docker-machine.mjs` is the single-file Docker reference for
`omega-machine-provisioner/v1`. Configure it through the existing
`createCommandMachineDriver({ command, args, isolationClass, env, envPassthrough })`
options; it does not add fields to the machine request protocol.

Every **new** container it starts has `--cap-drop ALL`,
`--security-opt no-new-privileges` and an explicit `--user`:

- On POSIX, a non-root caller's `uid:gid` is used (just `uid` if `getgid` is unavailable).
  Matching the host owner avoids changing ownership for operator-provided workspace mounts.
- On Windows, where `process.getuid` is absent, and on a POSIX host running as root,
  the fallback is `1000:1000`, not root. Prepare mounted directories/ACLs for that identity
  or select a suitable non-root user explicitly.
- Set `env: { OMEGA_MACHINE_DOCKER_USER: "2000:3000" }` on the command driver to override
  the user, or explicitly forward that variable with
  `envPassthrough: ["OMEGA_MACHINE_DOCKER_USER"]`. Values use Docker's `user[:group]`
  syntax (numeric IDs or image account names). Surrounding whitespace is trimmed;
  an unset or blank value uses the default. `0:0` runs as ROOT and is not recommended.
  `"root"` also selects root. Neither value restores capabilities or removes `no-new-privileges`.

The reference provisioner adds no bind mounts; its resource, label, image and idle-command
arguments are unchanged. Machine-exec workspaces live inside the machine's `/workspaces`.
Operator images must make that directory and any needed home/cache paths writable by the
selected user. Image-defined `USER` is overridden by this provisioner's explicit selection.
Existing containers adopted after a restart are not recreated or retroactively hardened;
replace them through the normal machine lifecycle to apply the new defaults.

If machine-exec cannot create its first workspace and stderr contains `EACCES`, `EPERM`
or `Permission denied`, its `spawn_failed` message includes the user-override hint.
Set `env: { OMEGA_MACHINE_DOCKER_USER: "UID:GID" }` on `createCommandMachineDriver`,
replacing `UID:GID` with an identity that can write the workspace.
Provision a new machine after changing this setting; adopted containers keep their existing user.
Rebuild images made from the earlier agent recipe to get writable `/workspaces` and `HOME` directories.

The repository's `provisioners/machine-images/omega-agent.Dockerfile` now defaults to
`USER node` (UID/GID `1000:1000`) after its root-required package installation and setup.
`/workspaces` and `HOME=/home/omega` are writable sticky directories (mode `1777`) so the
provisioner's numeric POSIX UID can create workspace files and install project-local npm
packages, including native builds. The shipped `/app` runtime remains root-owned. System
and global packages must be installed in image build steps before returning to `USER node`,
not by the default runtime user. With a direct `docker run`, use Docker's `--user` to
change the user; with the provisioner, use `OMEGA_MACHINE_DOCKER_USER` above. The image
is a monorepo build recipe, not part of the published package's file list. A container
remains one tenant's machine; its workspaces are not mutually isolated.

The smaller [`docker/sandbox.Dockerfile`](../../docker/sandbox.Dockerfile) also runs as
`node` after package installation and owns its unmounted `/workspace`. For direct runs,
Docker's `--user UID:GID` overrides the image default; on POSIX, matching the owner of a
bind-mounted workspace is usually appropriate. On Windows, arrange write access for
UID/GID `1000:1000` or explicitly choose a different non-root user. A bind mount replaces
the image directory's ownership; the image does not chown host files. The image alone
does not add capability or privilege-gain restrictions to direct `docker run` commands.

For the harness sandbox image, set `container: { user: "UID:GID" }` in the harness config.
For a direct provider, use `createContainerSandboxProvider({ user: "UID:GID" })`.
Replace `UID:GID` with a user/group that can access the mount.
The machine provisioner's environment variable does not configure this harness provider.
`0:0` runs as ROOT and is not recommended, including with direct `docker run --user 0:0`.
See the [private workspace guidance](../../docs/public-docs/deploy/docker.md#harness-sandbox-workspace-identity)
before choosing an override.

## Ledger orchestrator

`createLedgerOrchestrator` coordinates agents already registered on your app. It is
an opt-in, sequential task/progress-ledger loop, not the society runtime's
preplanned subtask/wave ledger. Every call uses that same app's `runJson` or `run`
path, retaining its guardrails, approvals, tracing and tenancy. No child app is
created. For example, given an app with `coordinator`, `researcher` and `writer`:

```ts
import { createLedgerOrchestrator, LedgerOrchestratorError } from "@omega/core";

const workflow = createLedgerOrchestrator({
  app,
  orchestrator: "coordinator",
  team: ["researcher", "writer"],
  maxTurns: 12,
  maxStalls: 2,
});
try {
  const result = await workflow.run("Compare the proposed approaches", {
    orgId: "example-org",
    workspaceId: "example-workspace",
    sessionId: "comparison-session",
    signal: AbortSignal.timeout(60_000),
  });
  console.log(result.answer, result.ledger, result.turns, result.replans);
} catch (error) {
  if (error instanceof LedgerOrchestratorError) console.error(error.code);
  else throw error;
}
```

The coordinator first returns a task ledger `{ facts: string[], plan: string[] }`.
Every decision returns exactly `{ requestSatisfied: boolean, inLoop: boolean,
progressMade: boolean, nextSpeaker: string, instruction: string }`;
`nextSpeaker` must name a team member, even on the satisfied decision. These
contracts are supplied to `runJson` as bounded JSON Schemas, with repairs disabled.
A selected member gets the task, instruction, ledgers and visible conversation
inside one host-labelled JSON envelope. Model text is never interpolated into a
system prompt or replayed as chat roles. JSON encoding separates data from host
instructions; it is not a guarantee that a model cannot be prompt-injected.

Each unsatisfied decision runs one member. A decision with `!progressMade` or
`inLoop` increments the consecutive stall count; progress resets it. At
`maxStalls`, the coordinator rewrites the task ledger **after** that member's
attempt, then resets the counter, only if another decision remains. A replan does
not consume another decision and never runs after the final allowed decision.
`requestSatisfied` runs the coordinator once more for the final textual answer,
without invoking a member. `maxTurns` counts decisions, including a satisfied
one; reaching it without satisfaction throws `MAX_TURNS`, never promoting a
member's output to a final answer. The helper makes at most `3 * maxTurns + 1`
app calls (including replans); each ordinary app call retains its own runtime
limits. Use an AbortSignal for an overall deadline.

The result is `{ answer, ledger: { task, progress }, turns, replans }`, with the
latest task and progress ledgers. Each turn is `{ speaker, instruction, output,
status: "completed" | "failed" }`. Member exceptions, blocked guardrails,
provider declines, handoffs, unmet completion contracts, halting context-rot or
reliability policies, truncated responses and invalid/oversized text become
failed turn entries. A present `metadata.adversarialVerification` receipt must
have status `verified`; refuted, abstained, deferred or otherwise unverified
outcomes fail closed for members and every coordinator phase. Absence of a
receipt means no verifier was configured, not proof of verification. String
content and `ContentPart[]` text parts are accepted; text parts are joined with
newlines before applying nonblank and length checks. Failed turn output is a
fixed host-authored reason, not the participant's claimed success or raw exception. The coordinator sees failures on
the next decision or replan. Coordinator failures are fatal, including failures
while writing the final answer. `LedgerOrchestratorError.code` is one of
`INVALID_OPTIONS`, `INVALID_TASK`, `INVALID_LEDGER`, `ORCHESTRATOR_FAILED`,
`MAX_TURNS`, `LIMIT_EXCEEDED` or `ABORTED`.

Only `userId`, `orgId`, `workspaceId`, `sessionId`, `metadata`, `signal` and
`traceParent` are forwarded from run options. Each app call gets fresh
null-prototype options and explicit empty history, preventing inherited options
from reappearing and the app's thread store from replaying raw
cross-agent messages. Journals, pending tool turns, receipt carry, checkpoints,
completion contracts, handoff routing, caller history and structured-output
options are **not** shared or forwarded. Registered runtime policies still apply.
Options use prototype-safe reads, and trap-only Proxy identity fields reject
before any provider call; descriptor-backed Proxy fields retain their values.
The team roster is copied at construction; each `run` owns independent ledgers.

Hard caps (`LEDGER_ORCHESTRATOR_LIMITS`) are measured in UTF-16 code units:

| Item | Limit |
| --- | --- |
| Progress decisions / consecutive stalls | 1–50 / 1–5 |
| Distinct team members | 1–16 |
| Agent ids and forwarded identity ids | 128; nonblank |
| Task, member output, final answer | 32,768 each; nonblank text |
| Facts and plan | 64 strings each, 4,096 per string |
| Progress instruction | 8,192 |
| Serialized visible conversation | 262,144, including labels and escaping |
| Serialized prompt envelope | 1,048,576, including labels and escaping |

Over-limit configuration/task inputs fail before dispatch. Oversized member text
is a failed attempt; an oversized final answer or accumulated conversation raises
a typed error. Conversation is never silently truncated. App-owned provider
response allocation, metadata, tools, memory and per-run budgets remain governed
by the caller's app. Tests use scripted/function providers, not live model calls.

## Read more

- [Documentation home](../../docs/public-docs/index.md), [concepts](../../docs/public-docs/concepts/index.md) and the [cookbook](../../examples/cookbook/README.md).
- [SDK and core exports](../../docs/public-docs/reference/sdk-api.md) and [packages](../../docs/public-docs/reference/index.md).
- [Architecture](../../ARCHITECTURE.md) and the [security policy](../../SECURITY.md).

## Self-selecting group chat

`createGroupChat` asks every member concurrently for a structured `{ score, message }`
bid through the ordinary `app.runJson` path. Guardrails, tracing, tools and tenancy
remain active; no separate provider shortcut is used. Only the winning message is
added to the shared transcript supplied to every member on the next turn.

```ts
import { agent, createGroupChat } from "@omega/core";

// `provider` is an existing ModelProvider configured by your application.
const members = ["planner", "critic"];
const chat = createGroupChat({
  agents: members.map((id) => agent({
    id, name: id, model: provider.id,
    instructions: "Contribute when you can improve the team's answer.",
    tools: [], memory: false
  })),
  providers: [provider],
  members,
  maxMessages: 8,
  lullThreshold: 0.1,
  recencyPenalty: 0.2
});
const result = await chat.run("Propose and critique a release plan", {
  signal: controller.signal, // an application-owned AbortController
  sessionId: "planning-session", userId: "user-1",
  orgId: "org-1", workspaceId: "workspace-1"
});
console.log(result.stopReason, result.transcript, result.bids);
```

Alternatively pass `{ app, members, maxMessages, ... }` with an existing Omega app;
do not combine `app` with `agents` or `providers`. Member ids must be unique,
non-empty and registered. `maxMessages` is required, an integer from **1 to 200**.
Each `run` starts a new transcript and recency state. All five run options above
are forwarded to every bid run (omitted identity ids retain normal app semantics).

Selection is deterministic: subtract `recencyPenalty` (default **0.2**, range 0–1)
from only the immediately previous speaker's score, clamp at zero, and select the
highest adjusted score. Ties use member declaration order, never completion order.
Lull is checked **before selection, against raw scores**, not adjusted scores:
if every successful score is strictly below `lullThreshold` (default **0.1**, range
0–1), stop with `lull`. Equality is eligible; recency alone never causes a lull.
The other stop reasons are `maxMessages`, `aborted`, and (when configured) `condition`.

### Composable termination

```ts
import { createGroupChat, maxMessages, textMention, timeout, tokenBudget, or } from "@omega/core";

const discussion = createGroupChat({
  app, members: ["planner", "critic"], maxMessages: 20,
  terminateWhen: or(
    textMention("READY", { fromAgents: ["critic"] }),
    maxMessages(8), timeout(30_000), tokenBudget(10_000)
  )
});
const stopped = await discussion.run("Agree on a release plan");
console.log(stopped.stopReason, stopped.conditionReason);
```

Factories return synchronous `TerminationCondition` callables taking a
`TerminationContext` of `{ transcript, elapsedMs, totalTokens }` and returning
`{ stop, reason }`. `transcript` contains only visible `GroupChatMessage` winners;
`elapsedMs` and `totalTokens` are finite non-negative counters. A non-stop result
has `reason: undefined`; a stop requires a non-empty string. Custom callbacks are
supported, receive isolated copies (also between composition siblings), and must
return synchronously. Invalid decisions throw `TypeError`; callback errors propagate
unless the run signal was aborted. Factories validate inputs and copy agent filters.

- `maxMessages(n)` and `tokenBudget(n)` accept positive safe integers, stopping at
  `transcript.length >= n` and `totalTokens >= n`. Reasons: `maxMessages`, `tokenBudget`.
- `textMention(text, { fromAgents? })` matches a non-empty, **case-sensitive literal
  substring only in winner.message**, never task/system/tool text, raw output, agent
  ids or losing bids. The optional filter uses exact agent ids; `[]` matches nothing.
  Reason: `textMention`.
- `timeout(ms)` accepts finite non-negative milliseconds and checks `elapsedMs >= ms`.
  Group chat uses a per-run monotonic clock. No timer or background cancellation is
  created; an in-flight turn may exceed the deadline. Reason: `timeout`.
- `externalStop(signal)` reads the supplied `AbortSignal.aborted` when evaluated,
  without listeners. It requests a cooperative condition stop, not bid cancellation.
  Reason: `externalStop`. Use `run(..., { signal })` for prompt cancellation instead.
- `and(...conditions)` stops only if all children stop, with reason
  `and(r1, r2, ...)`; `or(...conditions)` returns the first stopping child's reason.
  Both evaluate left-to-right with short circuiting and require at least one child.
  Composed trees have **at most 16 total nodes**, including each composition node
  and repeated occurrences of a child (therefore depth is also at most 16). Custom
  callbacks count as opaque leaves; arbitrary recursion inside user code is not bounded.

Conditions are evaluated **after each committed winner**, including the last allowed
turn; a condition stop returns `stopReason: "condition"` and `conditionReason`.
Existing max-message, lull and run-abort safeguards remain. Lull prevents committing
or evaluating a winner; run abort always takes precedence, even when selection or
condition evaluation triggers it. Other stop reasons omit `conditionReason`.
Without `terminateWhen`, results/prompts remain unchanged and no new clock or usage
reads occur. Counters and transcript reset for each invocation, including concurrent
runs; built-in conditions do not retain per-run state.

Token accounting includes **all completed bids**, not just winners, and known
`OmegaStructuredOutputError` usage. Aggregate `response.usage` (or error usage) is
preferred; otherwise `run.usage` is used. A valid `totalTokens` is authoritative;
otherwise valid non-negative finite `inputTokens + outputTokens + reasoningTokens`
are summed. Cache breakdown fields are not additional tokens. Counts saturate at
`Number.MAX_SAFE_INTEGER`. Missing, invalid or unreadable usage contributes zero;
unknown provider failures without exposed usage cannot be counted. This is a
post-turn reported-usage limit, not a hard spend cap, estimate or cancellation
mechanism: concurrent bids may overshoot the budget.

`selectSpeaker(bids, transcript)` optionally overrides the picker, not the lull
check. It is synchronous and receives isolated copies of the current turn's bids
and the committed transcript. Return any **successful** member id (even one below
the threshold); an unknown id or failed bidder raises `GroupChatSelectionError`.
Exceptions thrown by the callback propagate. Callback edits cannot rewrite the
real transcript or bid records.

`transcript` contains `{ agentId, message, score, turn }` with **raw** scores and
one-based turns. `bids` contains `{ turn, bids }` records in member order. Successful
bids have `status: "success"`, `score`, `adjustedScore` and `message`; failed bids
have `status: "failed"` and an `error` string. Invalid JSON/schema output, provider
errors and guardrail refusals are recorded and skipped, with no structured-output
repair attempts (`maxRepairs: 0`). If all members fail, `GroupChatAllBidsFailedError`
retains `turn`, the prior `transcript`, and all attempted `bids`.

Cancellation returns promptly with committed messages, without appending an
in-flight winner. Unsettled bids are marked `status: "aborted"`; an already-aborted
signal starts no bids. Late provider settlement cannot mutate the returned result.
The signal is forwarded, but providers/tools that ignore cancellation may continue
working. This is not a transaction: ordinary app memory, tools, tracing and optional
thread-store writes still occur for bids, including losers. Explicit empty history
prevents thread-store replay from adding losing bids to later prompts; use dedicated
agents with `memory: false` when automatic memory must not recall/store bid drafts.

Every result and `GroupChatAllBidsFailedError` carries `state`, a plain-JSON
`GroupChatState` snapshot of the conversation. `chat.run(task, { continueFrom: state })`
carries on from it: turn numbers continue after the saved ones, the last saved speaker
takes the recency penalty on the first continued turn, and bid prompts carry the last 200
messages (`omittedMessages` counts older ones) and the last 20 earlier tasks as
`earlierTasks`. `maxMessages` and `terminateWhen` cover the continued run only;
`selectSpeaker` also sees the saved messages. A state from a different member list, with a
bad message, or over 10 000 messages or 1 000 tasks throws a `TypeError` before any bid.
The state is explicit input, not memory on the chat, and bids still send `history: []`.

## Round-robin swarm

`createRoundRobinSwarm` runs every agent in a fixed order, round after round, over one shared transcript. Each turn is an ordinary `app.run` with no stored history: the prompt carries the task and every earlier turn, so each agent sees all the turns before its own. When the transcript is longer than `maxTranscriptChars` (default 32000), the oldest turns are left out first and a line says how many; a latest turn longer than the limit on its own is kept, cut to fit, and ends with `[clipped]`.

```ts
import { createRoundRobinSwarm } from "@omega/core";

const swarm = createRoundRobinSwarm({ app, agents: ["planner", "critic", "editor"], rounds: 2, maxTranscriptChars: 16_000 });
const { transcript, rounds, stopReason } = await swarm.run("Plan the launch.", { signal });
```

`transcript` lists every turn as `{ round, agentId, status, content, error? }`. A failing turn is recorded as `failed` and the swarm goes on; other agents see "(no answer)", never the error. With `failFast: true` the first failing turn throws a `RoundRobinSwarmTurnError` carrying the transcript so far. The signal is checked between turns: an abort returns `stopReason: "aborted"` with the turns already taken, and `rounds` counts only rounds every agent finished. `rounds` is 1 to 50.

Every agent's answer, including any tool output it echoes, reaches every later turn. Each turn is one transcript line with its text as a JSON string, so a turn cannot pass for another turn, a task line or a marker, and the prompt tells agents to treat entries as data, not instructions. That is framing, not isolation: do not pass one agent's untrusted input to an agent with more authority. Every turn runs with the run options' `sessionId`. With an app `threadStore`, each turn's prompt and answer are appended to that session, so a later ordinary run in it replays the interleaved turns; omit `sessionId` or pass a dedicated one to keep the swarm out of a conversation.

Every result and `RoundRobinSwarmTurnError` carries `state`, a plain-JSON `RoundRobinSwarmState`: `JSON.stringify` it to save it, and pass the parsed value as `continueFrom` to send a follow-up to the same team:

```ts
const first = await swarm.run("Draft the note.");
const saved = JSON.stringify(first.state);
const second = await swarm.run("Shorten it to 20 words.", { continueFrom: JSON.parse(saved) });
```

The follow-up prompt lists the earlier tasks and turns before this run's turns, each earlier task as its own `[task n] user: "..."` JSON-string line that counts toward `maxTranscriptChars` like any turn. Rounds are numbered after the saved ones (`Round 3 of 4`), while `result.rounds` and `result.transcript` cover only this run. A state from a different agent list, with a bad field, or over 10 000 turns or 1 000 tasks throws a `TypeError` before any agent runs. `history: []` stays: the state is explicit input, not a replayed thread. See [Round-robin swarm and group chat](../../docs/public-docs/orchestration/round-robin-and-group-chat.md).

## Mixture of agents

`createMixtureOfAgents` composes agents already registered on an existing app. It does
not create a child app, register agents, or replace their provider/tool/approval policies.

```ts
import { createMixtureOfAgents } from "@omega/core";

// app already registers analyst, critic and synthesizer.
const mixture = createMixtureOfAgents({
  app,
  proposers: ["analyst", "critic"],
  aggregator: "synthesizer",
  layers: 2,
});
const result = await mixture.run("Compare the two migration plans.", {
  userId: "user-1",
  orgId: "org-1",
  workspaceId: "workspace-1",
  signal: AbortSignal.timeout(30_000),
  maxToolCalls: 4,
});
console.log(result.output, result.aggregatorRunId);
// result.layers holds each layer's { agentId, answer, truncated? } entries.
// result.failures holds { layer, agentId, error } entries with one-based layer numbers.
```

The first layer receives the original non-blank task (up to 32,000 UTF-16 code units).
Each later layer receives the task and the previous layer's successful answers; the
aggregator synthesizes the last layer. `proposers` takes 1 to 16 distinct non-empty ids.
`layers` defaults to 1 (range 1 through 5), `maxConcurrency` defaults to the proposer
count (range 1 through 16), and `minAnswers` defaults to 1 (range 1 through the proposer
count). `timeoutMs` is optional (range 1 through 600,000 ms per participant). The
concurrency limit controls how many proposer runs a layer waits on, not live app work:
a timed-out run can keep working if the app ignores cancellation.

`layers` keeps the proposers' full answers while prompts forward at most 8,000 UTF-16
code units per answer. A `MixtureOfAgentsAnswer.truncated` flag marks this forwarding
cap, not an incomplete run. The mixture rejects a defined `RunOutput.outputTruncation`,
`RunOutput.truncated: true`, `stopReason: "deadline"` and `stopReason: "turn_limit"`,
among other incomplete results. `deadline.inMs` is set on `OmegaRuntime.run`, not
`app.run` or `mixture.run`. `maxTurns` is set on `createOmega` or `new OmegaRuntime`
and applies to every agent run on that app.

`MixtureOfAgentsError` includes `stage`, frozen `failures` and partial `layers`, and
`aborted: true` when the caller's signal skips or stops a stage. Without `timeoutMs`,
the mixture still waits for participant calls already started; `timeoutMs` bounds the
wait but does not stop the app's work. Read
[Mixture troubleshooting](../../docs/public-docs/orchestration/mixture-of-agents.md#troubleshooting)
for exact errors and recovery steps for quorum, timeout, incomplete answers and abort.

Every participant runs through the supplied `app.run`. The mixture chooses the agent,
ignores `agentId`, and defaults `maxHandoffs` to `0`; set it explicitly to allow routing.
Shared budgets and session state are not isolated by the mixture. Use an app with no
default runtime `journal`, and use direct app runs for task-scoped journals or resume
options (`pendingToolTurn`, `receiptCarry` and `handoffResume`). A `sessionId` without explicit `history` throws a `TypeError` before any participant runs.

## MALT swarm

`createMaltSwarm(app, { creator, verifiers, refiner, rounds?, concurrency? })` runs agents already registered on the app: the creator drafts an answer, 1 to 16 verifiers check the draft concurrently (at most `concurrency` at once) and each returns `{ verdict: "pass" | "fail", issues }` through `app.runJson` with no repair turn, and when any verdict fails the refiner revises the draft from the task, the draft and every verdict. The revision goes back to the verifiers, for up to `rounds` rounds (1 to 5, default 1).

```ts
import { createMaltSwarm } from "@omega/core";

const swarm = createMaltSwarm(app, { creator: "writer", verifiers: ["checker", "reader"], refiner: "editor", rounds: 2 });
const { text, final, rounds, failures } = await swarm.run("What is 17 + 25?", { signal });
```

`final` is `"verified"` when every verifier passed the returned draft, or `"rounds_exhausted"` when the last round still failed and `text` is the refiner's unchecked last revision. A verifier that fails or returns an invalid verdict counts as `fail` with a host-written issue and is listed in `failures`; a creator or refiner failure rejects with `MaltSwarmError` (`stage`, `round`, the completed `rounds`). Every member runs with its own guardrails, and no generated agent runs. Supported run options are snapshotted once, and `completionContract` applies only to the creator and refiner runs. The swarm rejects `agentId`, `journal`, `pendingToolTurn`, `receiptCarry` and `handoffResume`. With a `sessionId`, every run gets a derived one (`<sessionId>/malt-swarm/creator`, `.../verifier-<n>-r<round>`, `.../refiner-r<round>`). See [MALT swarm](../../docs/public-docs/orchestration/malt-swarm.md).

## Spreadsheet swarm

`createSpreadsheetSwarm` runs every agent registered on an existing app on every task: a table
of agents x tasks cells, each one ordinary `app.run(agentId, task, runOptions)`.

```ts
import { createSpreadsheetSwarm } from "@omega/core";

// app already registers analyst and critic.
const swarm = createSpreadsheetSwarm({ app, agents: ["analyst", "critic"], concurrency: 4 });
const table = await swarm.run({ csv: "task\nSummarize Q3\n\"Review \"\"plan B\"\"\"\n" }, {
  userId: "user-1", sessionId: "batch-7", signal: AbortSignal.timeout(60_000),
});
for (const row of table.rows) console.log(row.agentId, row.task, row.status, row.output ?? row.error);
await writeFile("results.csv", table.toCsv());
```

`run` takes an array of non-empty task strings or `{ csv }`. An RFC 4180 table's `task` column is
read, and a missing column is a `TypeError`. At most `concurrency` cells run at once: an integer
from 1 through 64, default 4. `agents` holds 1..64 distinct ids. A table larger than `maxCells` is
refused with `RangeError` before any cell runs, and before a task array or CSV is read in full: an
array's length is checked first, and CSV reading stops at the first task past the cap. In CSV, a
carriage return outside a quoted field must begin a CRLF line end; a lone one is a `SyntaxError`. `maxCells` is an integer from 1 through 1000 and
defaults to `SPREADSHEET_SWARM_MAX_CELLS` (1000).

`rows` come task by task, agents in configured order, whatever order the cells finish in. Each row is
`{ agentId, task, status, output | error, durationMs }`. One failing cell is `"failed"` with its
rejection, or with an Error for an incomplete result (for example, a defined `outputTruncation`
or blank text), and the other cells can still run. When the signal aborts, no new cell starts.
Cells skipped on abort are `"aborted"`, with the signal's reason and `durationMs` 0, and so is any in-flight cell
that then rejects. `run` settles only once the cells already in flight have settled, so an `app.run`
that ignores the signal keeps the table waiting.

`toCsv()` writes `agentId,task,status,output,error,durationMs` as RFC 4180 CSV. A cell starting with
`=`, `+`, `-`, `@`, tab or carriage return is prefixed with `'`, so a spreadsheet does not run it as
a formula. `parseCsv` and `toCsv` are exported for the same format.

Supported run options are snapshotted once. Signal, identity, hooks and budgets apply
to every cell. The cells are independent, so they do not share a session: with a `sessionId`, each
cell runs in its own session `${sessionId}/${agentId}/${taskIndex}` (`batch-7/critic/1` above), and
without one no session is passed. `journal`, `pendingToolTurn`, `receiptCarry` and `handoffResume` are
refused, and so is an app with a constructor journal.

## Auction swarm

`createAuctionSwarm(app, options)` asks agents already registered on the app to bid for a task,
then runs the task on the best bid only. Each bidder answers once through `app.runJson`, with no
repair turns, with `{ confidence, estimate?, plan? }`: `confidence` from 0 through 1, `estimate` 0 or
more, `plan` at most `AUCTION_SWARM_MAX_PLAN_CHARS` (2000) characters. The winner runs the task
through `app.run`. Like the mixture, it creates no child app and replaces no provider, tool or
approval policy.

```ts
import { AuctionSwarmError, createAuctionSwarm } from "@omega/core";

// app already registers writer, editor, translator and generalist.
const auction = createAuctionSwarm(app, {
  bidders: ["writer", "editor", "translator"], // 1 to 32 distinct registered ids
  reserve: 0.5, // lowest confidence that can win (default 0)
  fallback: "generalist", // runs the task when no bid meets the reserve
});
const { winner, bids, failures, text } = await auction.run("Write the launch note.");
```

Among bids that meet the reserve, the highest score wins. `score(bid, agentId)` runs for each
valid bid and defaults to `confidence`; a tie goes to the lower `estimate` (a bid without one
loses), then to the earlier bidder. `bids` lists every valid bid in `bidders` order, including
bids below the reserve. A run failure or invalid bid is listed in `failures` and cannot win. With no qualifying bid and no `fallback`, `run`
throws `AuctionSwarmError` with code `auction_no_award`, carrying `bids` and `failures`. At most
`concurrency` bids (default 8, at most 32) are in flight at once.

Supported run options are snapshotted once. `journal`, `pendingToolTurn`, `receiptCarry` and
`handoffResume` are refused, and so is an app with a constructor journal. Bids use the
auction's schema, `maxHandoffs: 0` and `maxRepairs: 0`; `completionContract` applies
only to the awarded task. The auction checks for abort before bids and after the
started bids settle, not after scoring or the award run. See the [auction run options](../../docs/public-docs/orchestration/auction-swarm.md#run-options) for session ids and
cancellation details.

## Forest router

`createForestRouter` picks one agent already registered on an existing app by semantic
similarity between the task and each agent's text, then runs it through `app.run`. Like
the mixture, it creates no child app and replaces no provider, tool or approval policy.

```ts
import { createForestRouter, ForestRouterError } from "@omega/core";

// app already registers coder, mathematician, poet and chef.
const router = createForestRouter({
  app,
  trees: [
    { id: "technical", agents: ["coder", "mathematician"] },
    { id: "creative", agents: ["poet", "chef"] },
  ],
  embed: async (texts) => myEmbedder.embedMany(texts), // one vector per text
  threshold: 0.35,
  fallback: "generalist", // optional; without it a low score throws ForestRouterError
});
const route = await router.route("Write a sonnet about the sea.");
// { treeId: "creative", agentId: "poet", score: 0.82, ranked: [{ treeId, agentId, score }, ...] }
const { output } = await router.run("Write a sonnet about the sea.", { userId: "user-1", signal });
```

Give exactly one of `trees` (each `{ id, agents }`, with distinct tree ids) or a flat
`agents` list. Across the whole router there must be **1..256 distinct agent ids**
(`FOREST_ROUTER_MAX_AGENTS`). An agent's text is its spec's own `description` and
`instructions` data fields, read through `app.getAgent(id)` and joined by a newline;
inherited fields and getters are not read. An agent with neither is embedded as its own
`name`, else its id, never as empty text, because some embedding providers refuse empty
input. The score is the cosine similarity between
the task vector and the agent vector, and 0 when either is all zeros. `ranked` lists
every agent best first; equal scores keep declaration order, so ties always go to the
agent declared first. `route` returns `treeId` only for a router built from `trees`.

`threshold` is a number from -1 through 1, and a best score equal to it wins. When the best score is below it, the route
goes to `fallback` (with `fallback: true`, no `treeId`, and the best score as `score`),
or, with no fallback, throws `ForestRouterError` (`code: "below_threshold"`, with
`threshold`, `score` and `ranked`). Without a threshold the best agent always wins. The
fallback id is checked through `app.getAgent` when the router is created; an unknown id
throws a `TypeError` then.

`embed(texts)` must return one dense, finite, nonempty vector per text, all of one
dimension; anything else is a `TypeError`. The router embeds every agent text in one
call, so `embed` must accept up to `FOREST_ROUTER_MAX_AGENTS` (256) texts at once; the
router does not split the batch. When `embed` is omitted the router uses the
app's own `embed` function; `OmegaApp` has no app-level embeddings provider, so with a
native app `embed` is required. The router embeds the agent texts once and caches the
vectors per router instance. It reads the agent texts again on every route and embeds
them again only when one changes (for example after `registerAgent` replaces an agent).
A failed batch is not cached. The task is embedded on every route.

`run(task, runOptions)` forwards the same per-run options as the mixture (signal,
session, history, identity, hooks and limits), snapshotted once, and refuses `journal`,
`pendingToolTurn`, `receiptCarry` and `handoffResume` with `TypeError` before embedding.
An aborted `signal` stops it before routing and after each embed, with the signal's
reason; no agent runs.
It returns `{ route, output }`, where `output` is the chosen agent's `RunOutput`. Tests
use a deterministic stub embedder, not live embedding or model evidence.

### Thread state: previous, entrypointFinal and getState

A successful invoke saves its JSON return value as the thread's previous state. Read it
with `getPreviousState()` inside the entrypoint body or a nested task. It is `undefined`
outside an entrypoint and on a thread's first invoke. Each call returns a new detached copy
of the saved snapshot that the type parameter does not check.

`entrypointFinal({ value, save })`, also available as `entrypoint.final`, returns `value`
to the caller and saves `save` as the next previous state. Both fields are required, and
`save` must contain only JSON values; otherwise it throws a `TypeError`.

Without the `stateJournal` option, the entrypoint keeps only the latest previous state of
each thread in memory. Pass a durable `OmegaDurableTaskJournalStore` as `stateJournal` to
keep it across restarts. It is separate from `journal`, so task records and their counts do
not change. One store can serve as both. A passed `stateJournal` gains one record for each
successful invoke.

A suspended invoke, a failed invoke and a return value that is not JSON leave previous
state unchanged. The non-JSON value still reaches the caller as is. With a `store`, previous
state is scoped by `orgId` and `workspaceId` as well as `threadId`.

`getState({ threadId })` reports the previous state and one entry per task step with its
latest status, and the result of a succeeded step. It takes the same options as `invoke`,
runs nothing and writes nothing.

Finished tasks replay on a later invoke, even with new input. Read previous state in the
entrypoint body, not inside a task, when the new value depends on it.

<!-- verified-by: packages/core/src/functional-api-parity.test.ts -->
```ts
import { entrypoint, entrypointFinal, getPreviousState } from "@omega/core";

const counter = entrypoint<number, { total: number }>(
  { name: "counter" },
  (increment) => {
    const total = (getPreviousState<{ total: number }>()?.total ?? 0) + increment;
    return entrypointFinal({ value: { total }, save: { total } });
  }
);

await counter.invoke(2, { threadId: "thread-1" }); // { total: 2 }
await counter.invoke(3, { threadId: "thread-1" }); // { total: 5 }
const state = await counter.getState({ threadId: "thread-1" });
console.log(state.previous); // { total: 5 }
```

**Limits.** There is no `stream()`, `getStateHistory` or task result cache yet. A passed
`stateJournal` keeps one previous record for each successful invoke and lists the thread's
records on each invoke; the default in-memory holder keeps one value per thread.
