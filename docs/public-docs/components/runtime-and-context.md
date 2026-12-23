# Runtime and context
<!-- page: type=core-component status=ready evidence=ci-replay applies-to=sdk -->

The runtime is the loop that runs an agent: it calls the model, runs the tools the model asks for, and gives each tool a context with the run's identity, sandbox, memory and cancel signal. Read this after [Agents](agents.md).

<!-- glance -->
- **Import:** `import { runAgent, createOmega, OmegaRuntime } from "@omega/core"`
- **Package:** `@omega/core`
- **Evidence:** tested in CI against recorded OpenAI responses
- **Run it:** `node scripts/docs/run-snippets.mjs --only components/runtime-and-context`
- **Errors:** [Running agents](../help/troubleshooting/running-agents.md)
<!-- /glance -->

## When to use

- **A tool needs the run's identity, sandbox or memory.** Read its context ([What a tool's context receives](#what-a-tools-context-receives)).
- **Runs belong to one user or thread.** Give them a session ([Sessions](#sessions)).
- **A user presses stop.** Cancel the run, and its tools ([Cancel a run](#cancel-a-run)).
- **Runs must stay small.** Set turn, time and call limits ([Limits on a run](#limits-on-a-run)).

<details><summary>Source</summary>

Each linked example has a keyless test in CI that replays recorded vendor replies. A run cancelled while its tool waits runs on a real model in `examples/docs/components/runtime-and-context/runtime.live.test.ts`: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/components/runtime-and-context/runtime.live.test.ts`. CI does not run it. A recorded run on Gemini 3.5 Flash through Vertex AI: `search started`, `search stopped` (the tool's context signal fired), then `run rejected: AbortError`, well before the tool's 30-second timer.

</details>

## When not to use

- **A long job queued for a worker.** Use a run store ([Durable runs](../orchestration/durable-runs.md)).
- **Several agents in a fixed order.** Use a [workflow](../orchestration/workflows.md).
- **Remember a conversation.** Use [short-term memory](short-term-memory.md).

## Smallest working example

A tool that answers from its context. The run options say who the run is for; the tool reads them:

<!-- include: examples/docs/components/runtime-and-context/smallest-example.ts#L3-L30 -->
```ts
import { runAgent, tool } from "@omega/core";

const whoAmI = tool({
  name: "who_am_i",
  description: "Return the caller's identity and plan.",
  inputSchema: {},
  execute: (_input, context) => ({
    userId: context.userId ?? null, // (1)
    sessionId: context.sessionId,
    plan: context.metadata?.plan ?? "free" // (2)
  })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Account helper",
      instructions: "Call who_am_i, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [whoAmI]
    },
    "Which plan am I on?",
    { run: { userId: "user-7", sessionId: "support-42", metadata: { plan: "pro" } } } // (3)
  );
  console.log(`tool saw: ${JSON.stringify(result.toolResults[0]?.content)}`);
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. The identity the caller passed, on every tool call of the run.
2. Free-form `metadata` from the run options, as JSON.
3. `runAgent`'s `run` option holds the per-run options; `app.run` takes the same fields as its last argument.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/runtime-and-context/smallest-example-no-key.ts -->
```text
tool saw: {"userId":"user-7","sessionId":"support-42","plan":"pro"}
answer: You are on the pro plan.
```

The model asked for `who_am_i`, the runtime ran it with a context built from the run options, and the model answered from the result. Nothing in the tool's arguments carried the identity: the model cannot forge `userId` or `sessionId`, because they come from your code.

## Options

A run is shaped by options at two levels: the runtime's, set once when you build it, and each run's own.

| Where you pass them | Type | Reference |
| --- | --- | --- |
| `runAgent(agent, input, options)`, `createOmega(options)`, `new OmegaRuntime(options)` | `OmegaRuntimeOptions` | [Runtime options](runtime-and-context-options.md#omegaruntimeoptions) |
| The input of `app.run` and `runAgent`, or `runAgent`'s `run` option | `RunInput`, `OmegaAppRunOptions` | [Agent options](agents-options.md#per-run-options) |
| `app.session(options)` | `OmegaSessionOptions` | [Agent options](agents-options.md#omegasessionoptions) |
| `runtime.run(agent, input, options)` | `OmegaRuntimeRunOptions` | [Runtime options](runtime-and-context-options.md#omegaruntimerunoptions) |

`runAgent` and `createOmega` build an `OmegaRuntime` from the runtime fields of their options and keep the rest for themselves. `app.run` forwards its supported per-run options to `runtime.run`, including `onModelStreamEvent`. For an agent with an explicit empty tool list, it also applies a strict allowlist when no tool forge is present.

<details><summary>Source</summary>

`createOmega` splits its options and builds the runtime (`packages/core/src/framework.ts:1734-1783`); what `app.run` passes to `runtime.run` (`packages/core/src/framework.ts:4688-4718`).

</details>

## What a tool's context receives

A tool's `execute(input, context)` receives the run's `ToolExecutionContext`. This tool reads every field and writes a memory record through it:

<!-- include: examples/docs/components/runtime-and-context/tool-context.ts#L5-L33 -->
```ts
const notePreference = tool({
  name: "note_preference",
  description: "Remember a preference of the user.",
  inputSchema: { preference: "string" },
  execute: async ({ preference }: { preference: string }, context) => {
    const record = await context.remember({ // (1)
      scope: "user",
      ownerId: context.userId ?? "anonymous",
      content: preference,
      tags: ["preference"],
      importance: 0.6
    });
    return {
      runId: context.runId.slice(0, 4), // (2)
      traceId: context.traceId.slice(0, 6),
      agent: context.agent.id,
      sessionId: context.sessionId,
      userId: context.userId ?? null,
      orgId: context.orgId ?? null,
      workspaceId: context.workspaceId ?? null,
      metadata: context.metadata ?? null,
      sandbox: context.sandbox.mode, // (3)
      signal: context.signal !== undefined, // (4)
      emitMedia: typeof context.emitMedia,
      learn: typeof context.learn,
      remembered: record.content
    };
  }
});
```

<!-- annotations -->
1. `remember` writes to the runtime's memory store. The record also appears on `result.memoriesWritten`.
2. Every run gets fresh `run_` and `trace_` ids; the example prints only their prefixes.
3. The run's sandbox; `none` here, because the agent has no sandbox policy.
4. The run's cancel signal, present when the caller passed one.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/runtime-and-context/tool-context-no-key.ts -->
```text
runId        "run_"
traceId      "trace_"
agent        "concierge"
sessionId    "trip-9"
userId       "user-7"
orgId        "acme"
workspaceId  "travel"
metadata     {"channel":"web"}
sandbox      "none"
signal       true
emitMedia    "function"
learn        "function"
remembered   "window seats"
written      window seats
```

| Field | What it is |
| --- | --- |
| `runId`, `traceId` | This run's ids; the trace id keys its trace events |
| `agent` | The running agent's spec |
| `sessionId` | The run's session: the one you passed, or a generated `session_` id |
| `userId`, `orgId`, `workspaceId` | The identity you passed, absent when you did not. An id only `Object.prototype` holds is not passed on, is not used for the automatic memory recall, and is not written as the owner, organization or workspace of the automatic session records. One the run input holds through its own class or base object counts. The same holds for a workflow's steps, a child workflow and a handoff hop |
| `metadata` | The run's `metadata` |
| `sandbox` | The run's [sandbox](sandbox.md); every file or command operation goes through it |
| `remember(record)` | Writes a memory record and returns it saved; when the agent sets `memoryConflictPolicy`, a write that policy blocks throws instead |
| `learn(signal)` | Offers a learning signal to the agent's learning policy; returns the captured item, or `undefined` when the agent's learning is off |
| `emitMedia(parts)` | Offers images or audio for the model to see with the tool's result; the value it returns says whether they were accepted |
| `signal` | The run's `AbortSignal` |
| `runContext` | The object passed as the `runContext` run option, by reference; absent when the run was given none, also on a resume that omits it |
| `toolCallId` | The model's id for this call; a nested call gets its own `<outer>.<n>` id, and a registry call made without an id has none |
| `messages` | A frozen copy of the transcript at the start of the tool batch (system message, user turn, assistant tool-call turn), built on first read and shared by the batch; absent in a nested call. Tool-call arguments are emptied (`{}`), because a guardrail redaction or an approval edit can change what a call runs with; read your own call's arguments from the tool's input. The bytes of binary parts are not frozen |

`orgId` narrows the runtime's own memory recall to one organization and is stamped on its automatic conversation records. It also reaches tools here, but a record `remember` writes carries only the fields you set.

<details><summary>Source</summary>

The two context types (`packages/core/src/types.ts:1477-1562`); the automatic session writes copy the run's organization (`packages/core/src/runtime.ts:9789-9802`, `packages/core/src/runtime.ts:9823-9838`); `remember` and `learn` in the runtime (`packages/core/src/runtime.ts:8216-8287`); `learn` returns `undefined` when learning is off (`packages/core/src/learning.ts:1561-1576`).

</details>

## Sessions

`app.session(options)` returns a session that applies one session id, user, organization, workspace and metadata to every run it makes. Options you pass to one call override the session's, and metadata is merged:

<!-- include: examples/docs/components/runtime-and-context/sessions.ts#L5-L17 -->
```ts
export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [agent({ name: "Helper", instructions: "Answer briefly.", model })]
  });
  const session = app.session({ id: "chat-1", userId: "user-7", metadata: { plan: "pro" } }); // (1)
  const first = await session.run("My name is Ada.");
  const second = await session.run("What is my name?"); // (2)
  console.log(`sessions: ${first.sessionId}, ${second.sessionId}`);
  console.log(`second answer: ${second.content}`);
  return { first, second };
}
```

<!-- annotations -->
1. Every run of this session carries `chat-1`, `user-7` and the metadata.
2. The second run's model sees only the system prompt and this message.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/runtime-and-context/sessions-no-key.ts -->
```text
sessions: chat-1, chat-1
second answer: I don't know your name yet.
```

A session keeps identity, not the conversation. To continue one, pass the earlier turns as `history`, or turn on session memory; [Short-term memory](short-term-memory.md) compares the two.

<details><summary>Source</summary>

`OmegaSession` (`packages/core/src/framework.ts:2725-2761`) and how it merges a call's options over its own (`packages/core/src/framework.ts:2834-2852`).

</details>

## Cancel a run

Pass an `AbortSignal` as `signal`. Aborting it rejects the run with the signal's reason, an `AbortError` unless you passed your own `Error` to `abort()`. Any other reason, such as a string, gives a plain `Error` that says what was cut short, such as `Runtime run aborted.` A signal that is already aborted rejects before any model call. The runtime also hands the signal to each tool as `context.signal`:

<!-- include: examples/docs/components/runtime-and-context/cancel.ts#L5-L42 -->
```ts
export async function main() {
  const cancel = new AbortController();
  const events: string[] = [];
  const slowSearch = tool({
    name: "slow_search",
    description: "Search a slow index.",
    inputSchema: { query: "string" },
    execute: async ({ query }: { query: string }, context) => {
      events.push("search started");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        context.signal?.addEventListener("abort", () => { // (1)
          clearTimeout(timer);
          events.push("search stopped");
          resolve();
        });
      });
      return { query, hits: [] };
    }
  });
  setTimeout(() => cancel.abort(), 100); // (2)
  try {
    await runAgent(
      {
        name: "Researcher",
        instructions: "Search, then answer.",
        model: "openai:gpt-4o-mini",
        tools: [slowSearch]
      },
      "Find papers on sandboxing.",
      { run: { signal: cancel.signal } } // (3)
    );
  } catch (error) {
    events.push(`run rejected: ${(error as Error).name}`);
  }
  for (const event of events) console.log(event);
  return events;
}
```

<!-- annotations -->
1. The tool stops its own work when the run is cancelled.
2. Cancel 100 ms in, while the search is running.
3. The run's signal.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/runtime-and-context/cancel-no-key.ts -->
```text
search started
search stopped
run rejected: AbortError
```

The runtime cannot stop a tool body it does not own. A tool that ignores `context.signal` runs to its end, and the run rejects only after that tool returns, so pass the signal on to any slow work.

<details><summary>Source</summary>

The signal on the run input and on the tool context (`packages/core/src/types.ts:1544-1548`, `packages/core/src/types.ts:1805-1813`). A turn's tool calls are awaited before the run checks the signal again (`packages/core/src/runtime.ts:8787-8824`). The run rejects with the signal's reason when it is an `Error`, and otherwise with a plain `Error`: `Runtime run aborted.`, or a message naming the model request or stream in flight (`packages/core/src/runtime.ts:11626-11634`, `packages/core/src/runtime.ts:11703-11734`, `packages/core/src/runtime.ts:10799`, `packages/core/src/streaming.ts:380-388`).

</details>

## Limits on a run

`maxTurns` bounds how many model turns may call tools; the default is 8. When the last of them still asks for a tool, the runtime makes one more request with tool calls turned off, retries it once, and then throws `OmegaFinalResponseRequiredError`:

<!-- include: examples/docs/components/runtime-and-context/limits.ts#L12-L30 -->
```ts
export async function main() {
  try {
    await runAgent(
      {
        name: "Monitor",
        instructions: "Ping until the service answers.",
        model: "openai:gpt-4o-mini",
        tools: [ping]
      },
      "Is the service up?",
      { maxTurns: 1 } // (1)
    );
    return "answered";
  } catch (error) {
    const { name, code } = error as Error & { code?: string }; // (2)
    console.log(`${name} (${code})`);
    return code;
  }
}
```

<!-- annotations -->
1. One turn may call tools.
2. The error's `code` is stable: `OMEGA_FINAL_RESPONSE_REQUIRED`.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/runtime-and-context/limits-no-key.ts -->
```text
OmegaFinalResponseRequiredError (OMEGA_FINAL_RESPONSE_REQUIRED)
request 1: tool_choice "auto"
request 2: tool_choice "none"
request 3: tool_choice "none"
```

A model that keeps calling tools on every turn therefore gets `maxTurns + 2` requests. `unboundedTurns: true` removes the limit instead of setting a large number.

The other limits:

- `maxToolCalls` caps the tool calls one invocation admits; calls past it get a failed result without running, and the model then must answer. It is an `OmegaRuntimeRunOptions` field of `runtime.run`; `app.run(input, { maxToolCalls })`, `session.run` and `runAgent(agent, input, { run: { maxToolCalls } })` pass it through ([example](runtime-and-context-options.md#maxtoolcalls-and-toolcallbudget)). `toolCallBudget` shares one such cap across nested runs.
- `maxModelCalls` and `toolCallLimits` are hard stops: a run that would send one model request too many, or call a tool once too often, ends with `OmegaRunLimitExceededError` instead of an answer. The `toolCallLimits` key `"*"` counts the calls of all tools together ([Limit model and tool calls](middleware-and-wrappers-limits.md#limit-model-and-tool-calls)).
- `maxHandoffs` on `app.run` bounds how many handoffs are routed in one call ([Handoffs and teams](../orchestration/handoffs-and-teams.md)).
- `spendBudget` refuses a model call that would pass a token or US-dollar cap ([Cost and budgets](../production/cost-and-budgets.md)).

<details><summary>Source</summary>

The default and the final-response turn (`packages/core/src/runtime.ts:2389`, `packages/core/src/runtime.ts:4569-4578`); the error and its message (`packages/core/src/runtime.ts:908-943`); the `maxToolCalls` value check (`packages/core/src/runtime.ts:2775-2778`), and the calls past the cap, refused without running before the final request (`packages/core/src/runtime.ts:6803-6880`, `packages/core/src/runtime.ts:6948-6996`).

</details>

## Reasoning and citations

`result.reasoning` and `result.citations` hold the reasoning blocks and the citations of the final model turn, as LangChain's `AIMessage.content_blocks` does. Each is absent when the provider reported none. The fields are not sent back to the model.

| Provider | What fills `reasoning` | What fills `citations` |
| --- | --- | --- |
| Anthropic | `thinking` and `redacted_thinking` blocks | Document citations (`char_location`, `page_location`, `content_block_location`, `search_result_location`) and web citations |
| OpenAI Responses | Nothing | `url_citation` annotations, with `start` and `end` |
| Chat Completions | `reasoning_content` | Nothing |
| Vertex Gemini native | Thought parts | Nothing |

The unit of `start` and `end` depends on `type`: character offsets for `url_citation` and `char_location`, page numbers for `page_location`, block indexes for the two block types.

<details><summary>Source</summary>

The `ModelReasoningBlock` and `ModelCitation` types, and the fields on `ModelResponse` and `RunOutput` (`packages/core/src/types.ts:579-615`, `packages/core/src/types.ts:1606-1616`); the tests for each provider, the final turn and the guardrail cases (`packages/core/src/final-message-content-blocks.test.ts:87-321`).

</details>

## Coming from LangChain

LangChain hands a tool a ToolRuntime, typed by the agent's context_schema. Omega hands it a `ToolExecutionContext`:

<!-- table: filter -->
| LangChain | In Omega |
| --- | --- |
| context_schema and runtime.context | `context.runContext`, the object you pass as the run option `runContext`. Type it with your own interface: `context.runContext as RunDeps`. The run's identity fields and `metadata` stay JSON only |
| runtime.store | `context.store`, the cross-thread JSON store, present when configured; `context.recallMemory` reads and `context.remember` writes the runtime's memory store |
| runtime.state | `context.messages`, a read-only snapshot of the transcript, with tool-call arguments emptied |
| runtime.stream_writer | No equivalent: a tool cannot stream progress to the caller. `context.emitMedia` sends images or audio to the model |
| runtime.tool_call_id | `context.toolCallId` |
| config with configurable | The run options: `userId`, `sessionId`, `orgId`, `workspaceId` and `metadata` |
| Cancellation | `context.signal` |

To give a tool an object that is not JSON, such as a database client, pass it as the run option `runContext`. It reaches tools and model and tool middleware by reference, and stays out of traces, the run's output, journals, checkpoints and provider requests. The participants of a composed or majority-voting run share the same object. Pass it again when you resume a run:

<!-- include: examples/docs/components/runtime-and-context/run-context.ts#L5-L36 -->
```ts
export interface OrdersClient {
  openOrders(userId: string): Promise<string[]>;
}

export interface RunDeps {
  orders: OrdersClient;
}

export const openOrdersTool = tool({
  name: "open_orders",
  description: "List the user's open orders.",
  inputSchema: {},
  execute: async (_input, context) => {
    const deps = context.runContext as RunDeps; // (1)
    return { orders: await deps.orders.openOrders(context.userId ?? "anonymous") };
  }
});

export async function main(deps: RunDeps) {
  const result = await runAgent(
    {
      name: "Orders",
      instructions: "Use open_orders.",
      model: "openai:gpt-4o-mini",
      tools: [openOrdersTool] // (2)
    },
    "What orders do I have open?",
    { run: { userId: "user-7", runContext: deps } } // (3)
  );
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. The tool reads the client from its context; the user still comes from the run.
2. The tool holds no client, so one definition serves every run.
3. Pass the client with the run, next to the identity fields.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/runtime-and-context/run-context-no-key.ts -->
```text
answer: You have one open order, A-1042.
client asked about: user-7
```

The test uses an in-memory client, and checks that it was asked about `user-7` and that the model received that user's order.

The alternative is to create the tool with the object, and the per-user values still come from the context:

<!-- include: examples/docs/components/runtime-and-context/inject-client.ts#L9-L33 -->
```ts
export function openOrdersTool(client: OrdersClient) {
  return tool({
    name: "open_orders",
    description: "List the user's open orders.",
    inputSchema: {},
    execute: async (_input, context) => ({
      orders: await client.openOrders(context.userId ?? "anonymous") // (1)
    })
  });
}

export async function main(client: OrdersClient) {
  const result = await runAgent(
    {
      name: "Orders",
      instructions: "Use open_orders.",
      model: "openai:gpt-4o-mini",
      tools: [openOrdersTool(client)] // (2)
    },
    "What orders do I have open?",
    { run: { userId: "user-7" } } // (3)
  );
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. The client comes from the closure, the user from the run.
2. Build the tool with the client you hold, for example once when your server starts.
3. The same tool serves each user of each run.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/runtime-and-context/inject-client-no-key.ts -->
```text
answer: You have one open order, A-1042.
client asked about: user-7
```

The test uses an in-memory client, and checks that it was asked about `user-7` and that the model received that user's order.

<details><summary>Source</summary>

The context types, and every field a tool receives (`packages/core/src/types.ts:1710-1823`).

</details>

## How it behaves under failure

| Situation | What happens |
| --- | --- |
| The model, a tool or a skill the agent names is not registered | The run rejects with `Agent contract blocked: …` before the first model call |
| A tool throws | A failed tool result (`ok: false`) the model reads; the run goes on |
| A tool call breaks the tool's input schema | A failed tool result that says what was wrong; `execute` does not run |
| The provider declines a turn, with or without tool calls | The run returns at once with `result.decline` set; none of the turn's tool calls runs, and each is a failed tool result with the error `not run: the provider declined this turn` |
| The provider stops a tool-call turn at its output limit, such as `length` or `max_tokens` | None of the turn's tool calls runs; each is a failed tool result whose error starts `not run: the provider stopped this turn at its output limit`, and the model is asked again. The calls still count toward `maxToolCalls` and `toolCallLimits`. On the final-response turn, the final-response denial applies instead |
| The signal is aborted | The run rejects with the signal's reason: an `AbortError`, or the `Error` you passed to `abort()`; any other reason gives a plain `Error` that says what was cut short, such as `Runtime run aborted.` or `Model stream aborted.` |
| The model keeps calling tools past `maxTurns` | `OmegaFinalResponseRequiredError`, code `OMEGA_FINAL_RESPONSE_REQUIRED` |
| The model returns nothing a user can read | The same error, with a message that says so |
| A spend budget would be passed | `OmegaSpendBudgetExceededError`, before the call |
| The vendor returns an error status | `ModelProviderHttpError` carries the status and vendor's body; `createProviderFromModel` retries eligible refused requests unless retries are disabled. One-key gateway dispatch evidence can prevent a retry ([Model provider errors](../help/troubleshooting/model-provider-errors.md)) |
| `app.run` names an unknown agent | `Unknown agent: <id>` |

<details><summary>Source</summary>

The contract check and the failed-result rule (`packages/core/src/runtime.ts:3160-3181`, `packages/core/src/tools.ts:644-662`); the tool result for a thrown error (`packages/core/src/types.ts:2150-2154`); the final-response error (`packages/core/src/runtime.ts:908-943`); the abort messages (`packages/core/src/runtime.ts:11626-11634`, `packages/core/src/runtime.ts:11703-11734`, `packages/core/src/streaming.ts:380-388`); the vendor error (`packages/core/src/models.ts:1306-1308`), and `createOmega` registering providers as given, with no retry wrapper (`packages/core/src/framework.ts:5501-5513`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `app.run` and `runAgent` pass `modelSettings`, `maxToolCalls`, `toolCallBudget`, `journal` and the loop hooks (`onModelStreamEvent`, `onModelResponse`, `onToolPlan`, `onToolExecutionStarted`, `onToolExecutionSettled`, `onToolResult`, `onTurnCommitted`) to every agent run. In a routed handoff chain `maxToolCalls` therefore counts each hop separately; share one `toolCallBudget` to cap the whole chain. The durable-run options (`pendingToolTurn`, `receiptCarry`, `onToolApprovalPending`), `initialToolChoice`, `initialReasoningEffort` and `strictToolAllowlist` stay options of `runtime.run` only.
> - A session carries identity, not the conversation. Pass `history` or turn on session memory to continue one.
> - The runtime's automatic memory writes are session-scoped, and carry the run's `orgId` and `workspaceId` only when the run sets them. See [Memory in agents](../memory/in-agents.md).
> - Cancelling a run does not stop a tool that ignores `context.signal`, and the run rejects only once that tool returns.
> - A tool's context carries JSON `metadata` only, and has no stream back to the caller, no view of the transcript and no tool call id.
> - `result.reasoning` is absent when an output check is set, and both `result.reasoning` and `result.citations` are absent when an output guardrail redacted or blocked the answer, or the provider reports none. Middleware that replaces the final answer keeps both from the original final turn.
> - Default retries require replay eligibility as well as a transient classification; one-key gateway dispatch evidence can prevent a retry. See [Middleware and wrappers](middleware-and-wrappers.md).

## Related

<!-- cards -->
- [Cancel a run](../how-to/agents/cancel-a-run.md): stop a run from a user action.
- [Limit turns and tool calls](../how-to/agents/limit-turns-and-tool-calls.md): bound what one run can do.
- [Continue a conversation](../how-to/agents/continue-a-conversation.md): carry turns across runs.
- [Agent options](agents-options.md): every runtime and per-run option, with examples.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Runtime options](runtime-and-context-options.md): every field of `OmegaRuntimeOptions`, and the options of `runtime.run`.
- [Events and hooks](events-and-hooks.md): watch a run as it happens.
- [Sandbox](sandbox.md): what `context.sandbox` confines.
<!-- /cards -->
