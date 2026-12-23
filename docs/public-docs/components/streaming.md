# Streaming
<!-- page: type=core-component status=ready evidence=ci-replay -->

Streaming normally delivers events while the model writes. An active final-answer verifier or output-stage guardrail check instead holds back the runtime callback's answer while checks are pending. Read this after [Models and providers](models-and-providers.md).

<!-- glance -->
- **Import:** `import { runAgent, streamModelResponse, collectModelStream } from "@omega/core"`
- **Package:** `@omega/core`
- **Evidence:** tested in CI against fixture responses
- **Run it:** `pnpm docs:snippets --only components/streaming`
- **Errors:** `Model provider <id> does not support streaming.` and the rest in [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **Show the answer while it is written.** Print deltas ([smallest example](#smallest-working-example)).
- **Show tool calls as they happen.** The smallest example prints each call as it streams ([Smallest working example](#smallest-working-example)); [Events](#events) lists every kind.
- **Stream one model call, no agent.** ([Stream without an agent](#stream-without-an-agent)).
- **Show what a team or a nested agent writes.** Hear member and tool-child tokens with their namespace ([Stream tokens from teams and nested agents](#stream-tokens-from-teams-and-nested-agents)).
- **A browser UI.** Send the stream over server-sent events ([Send the stream to a browser](#send-the-stream-to-a-browser), [Web chat app](../tutorials/web-chat-app.md)).

<details><summary>Source</summary>

Each linked example has a keyless test in CI that replays recorded vendor replies. `onModelStreamEvent` on Vertex AI's streaming route (`createVertexGeminiStreamingProvider`) runs on a real model in `examples/docs/components/streaming/streaming.live.test.ts`: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/components/streaming/streaming.live.test.ts`. CI does not run it. A recorded run on Gemini 3.5 Flash through Vertex AI: the text arrived in many `model.stream.delta` events, between `model.stream.started` and `model.stream.completed`, and the deltas joined into the final answer.

</details>

## When not to use

- **A batch job nobody watches.** Wait for the result; streaming adds nothing ([Agents](agents.md)).
- **A typed JSON value.** Use [structured output](structured-output.md); a partial object is not valid.
- **Audit or tracing.** Use [events and hooks](events-and-hooks.md).

## Stream an entire agent run

`streamRun(app, agentName, input, options?)` returns a lazy, single-consumer `AsyncIterable<RunStreamEvent>` with six typed channels. It composes the existing run callbacks rather than replacing their behavior.

Iterate it with `for await`, and branch on `event.channel`: a `message` event whose `event.event.kind` is `"model.stream.delta"` carries the next text in `event.event.content`, and a `final` event carries the run's answer in `event.output.content`.

`message` carries model presentation events, including retractions. `tool` distinguishes streamed fragments/presentations (`kind: "stream"`), planned calls (`"call"`, not proof of execution), and ordered results (`"result"`). `progress` carries `reportToolProgress(update)` JSON within this run; tools can put correlation ids in their updates. `step` carries the committed model turn and runtime context, not workflow-node events.

Normal completion emits one `final` containing the original `RunOutput`. An approval suspension that reaches `onToolApprovalPending` ends with `interrupt`, carrying `error`, `turn` and `context`; resume with `pendingToolTurn: event.turn` and `receiptCarry: event.turn.receiptCarry`. Other run errors throw after queued events. Caller-hook failures still propagate according to their existing hook contract.

Breaking the loop aborts the run and detaches the adapter's abort listener; tools must cooperate with their signal. Options use `app.run` semantics, including `options.signal` taking precedence over an input object's signal. Events buffer in arrival order, so consume promptly. Only model presentation events follow the publication rules below: tool results, checkpoints and final output are not newly sanitized for display.

## Smallest working example

Pass `onModelStreamEvent` in `run`, and write each text delta as it arrives:

<!-- include: examples/docs/components/streaming/stream-text.ts#L3-L38 -->
```ts
import { runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(write: (text: string) => void = (text) => process.stdout.write(text)) {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    {
      run: {
        onModelStreamEvent: (event, context) => { // (1)
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            write(event.content); // (2)
          } else if (event.kind === "model.stream.tool_call") {
            write(`[turn ${context.turn}: ${event.toolCall?.name}]\n`); // (3)
          } else if (event.kind === "model.stream.completed" && context.turn > 0) {
            write("\n");
          }
        }
      }
    }
  );
  return result; // (4)
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. In this example no verifier or output check is configured, so every provider event reaches the callback with the run's context.
2. A piece of the answer. Written in order, the deltas spell the whole text.
3. `context.turn` counts the run's model calls from 0.
4. The result is the same as without streaming.

Against recorded OpenAI replies, the example writes this:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/streaming/stream-text-output.ts -->
```text
[turn 0: get_weather]
In Lisbon today it is sunny and 24 degrees.
```

The first model call streams only a tool call: its arguments as `tool_call_delta` fragments, then the whole call. The runtime runs the tool, and the second call streams the answer in pieces. `runAgent` still resolves to the whole `RunOutput` when the run ends.

<details><summary>Source</summary>

With a stream callback, an output-stage check holds provider events; an active final-answer verifier also holds them unless provisional verifier streaming is enabled for a run with no recorded mutating tool evidence (`packages/core/src/runtime.ts:5646-5652`, `packages/core/src/runtime.ts:12603-12610`). Without an output hold, that verifier opt-in captures a provisional draft rather than keeping every event private (`packages/core/src/runtime.ts:5653-5654`). Selected held terminal text is released after output checks and answer qualification (`packages/core/src/runtime.ts:9679-9717`, `packages/core/src/runtime.ts:9804-9821`).

</details>

## Options

Streaming has four parts you configure or read: the `onModelStreamEvent` callback, the `streaming` mode, the `ModelStreamEvent` it receives, and the options of `collectModelStream`. Full reference: [`@omega/core` exports](../reference/sdk-api.md).

### `onModelStreamEvent`

`onModelStreamEvent(event, context)` is an option of `app.run`, `app.runJson` and `session.run`, and of `runAgent` under `run`. The runtime awaits each callback. Without a publication hold, it reads the next provider event only after the callback returns; with a hold, it collects provider events privately and awaits the callback during publication.

- **`event`** is a `ModelStreamEvent`, described below.
- **`context`** is the run's context (`runId`, `traceId`, `agent`, `sessionId`, and `userId`, `orgId`, `workspaceId` and `metadata` when the run has them). It adds **`turn`**, the index of the model call in the run from 0, and **`model`**, the agent's model id.
- **`context.provisional`** is `true` only on the live completion-contract path when the contract can send the turn back and no verifier/output-check hold is active. A withdrawn draft is followed by `model.stream.retracted`: drop what you showed for that turn. Held verifier candidates are not delivered as live provisional drafts.

When `app.run` routes a handoff (`maxHandoffs` unset or above 0), every agent in the chain streams to the same callback. Tell them apart by `context.agent.id`.

#### Publication after checks

By default, an active `adversarialVerify` final-answer verifier, or a guardrail with an output-stage check, holds the callback's provider events. Output checks include builtins and attached checks at any severity, including warnings. Input-only checks do not activate it. The hold allows terminal publication only after configured checks finish; structural provider declines skip verification.

A `runtime.run` call can stream verifier drafts provisionally by passing `streamReadOnlyVerificationTurns: true` as its own property. It applies while every completion tool the turn ran is non-mutating: declared `readOnly: true` and not `metadata.executionOrder: "serial"`, as the tool loop reads those declarations, so an ambiguous Proxy read counts as serial. A turn that ran no tools qualifies too. Output-stage checks still hold the events, and `app.run`, `app.runJson`, `session.run` and `runAgent` do not forward the option. A refuted or abandoned draft that was shown is followed by `model.stream.retracted`; an abort emits nothing more. The publication rules below describe held streams.

To disable final-answer verification, omit the runtime's `adversarialVerify` option, or pass `skipAdversarialVerify: true` to `runtime.run` for one run. Output checks still hold the callback. Live callbacks require no output-stage checks and either no active verifier or the runtime-only provisional-streaming conditions above.

Set `streaming: "off"` to disable callback events, not checks. Tool arguments and diagnostic channels remain outside the terminal-answer publication boundary.

- **Terminal answer:** after verification when applicable, output checks and final answer qualification, the callback receives `started`, one `delta` with the entire final content, then `completed` with that same content. Usage appears when reported, unless the tool presentation already includes it. This projection does not replay provider chunks or include `provisional`, `synthetic`, `fallback` or provider metadata. Raw events, reasoning, argument fragments and provider failure events stay private.
- **Tool presentation:** before dispatch and answer checks, the callback receives `started`, whole `tool_call` events, and `completed` with empty content, presented calls and reported usage. Each call contains only `id`, `name` and cloned `arguments`. Replay metadata and opaque diagnostics are omitted without changing canonical calls. These arguments serve tool or approval interfaces; output checks do not inspect them.
- **Terminal tool turn:** an output-check-only run can end on a handoff, reliability halt, context-rot halt or context-manager escalation. Its checked text follows once in a terminal sequence with the same `context.turn`. Calls and usage are not repeated. An active verifier withholds a tool-bearing terminal claim it has not checked.
- **Resumed terminal turn:** restoring an approval checkpoint makes no model call and replays no tool cards or usage. If the restored turn ends an output-check-only run, checked text is published once; an active verifier withholds it. Streaming-off and dual-process routes gain no resume events.
- **Provider decline:** a structural `classifier_refusal` or `content_blocked` outcome skips the verifier. When the verifier is active, its receipt says `declined`, not `verified`. Output checks and final answer qualification still apply. The terminal projection retains only `kind` and `providerReason` from `response.decline`, omitting category, explanation and other diagnostics. Empty content stays empty unless checks or final qualification replace it. Declined, unrun calls are not presented. The runtime invents no refusal text.
- **Rejected or interrupted held candidate:** refuted and abstained answers stay withheld, including with `exhaustion: "deliver_refuted"`. A discarded turn may produce a content-free `retracted` event even though no draft was shown. A thrown check or cancellation before publication emits no terminal answer. Handle the run's rejection rather than depending on a streamed `failed` event.

`onModelResponse`, trace/diagnostic hooks and direct provider helpers are separate channels, not publication-safe substitutes. `RunOutput` retains its configured return policy: blindly publishing `result.content` (including a browser `done` payload) can expose an explicitly returned refuted or otherwise unverified answer. These callback rules do not change those return policies.

<details><summary>Source</summary>

Hold and projections: `packages/core/src/runtime-stream-hold.ts:7-75`. Runtime selection and terminal publication are cited in the options source block below. Deterministic regression fixtures: `packages/core/src/runtime-stream-decline.test.ts:29-105`, `packages/core/src/runtime-stream-terminal-tools.test.ts:62-145`, `packages/core/src/runtime-stream-resume.test.ts:75-165`, `packages/core/src/runtime-stream-middleware.test.ts:8-49`.

</details>

### `streaming`

`streaming` is an option of `runAgent` and `createOmega`, of type `RuntimeStreamingMode`. It decides how model calls are made:

- **`"auto"`**, the default, streams whenever the provider has a `stream()` method. Otherwise it calls `generate()`. Without a hold, the callback gets `started` before the call, a whole-answer `delta` if the answer is nonempty, and `completed` (or `failed`, with the error, when the call fails), marked `metadata.synthetic: true` and `metadata.fallback: true`. These synthetic events are not recorded in the trace, and a workflow step neither records nor emits them as `workflow.model.stream`. With a hold, they are captured privately; only the projections above reach the callback, without those flags or an early `started`.
- **`"off"`** calls `generate()` every time. The request goes out without streaming, and the callback receives nothing, even when a verifier or output check is configured.
- **`"required"`** refuses a provider without `stream()` before calling it: `Model provider <id> does not support streaming.` It requires streaming transport, not live answer publication: a configured hold still applies.

<!-- include: examples/docs/components/streaming/streaming-modes.ts#L3-L16 -->
```ts
import { runAgent, type RuntimeStreamingMode } from "@omega/core";

export async function main(streaming: RuntimeStreamingMode, model = "openai:gpt-4o-mini") {
  const kinds: string[] = [];
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model },
    "What is the capital of Portugal?",
    {
      streaming, // (1)
      run: { onModelStreamEvent: (event) => { kinds.push(event.kind); } }
    }
  );
  return { content: result.content, kinds };
}
```

<!-- annotations -->
1. The test runs it three ways: `"auto"` and `"required"` stream from OpenAI; `"off"` sends a plain request and the callback sees no events; `"required"` with the echo model throws before any call, and `"auto"` with echo gives the callback the synthetic `started`, `delta` and `completed`.

Against a recorded OpenAI reply and the built-in `echo` model, the modes print this:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/streaming/streaming-modes-output.ts -->
```text
openai auto     streaming request events: started, delta x2, completed (+9 raw)
openai off      plain request     events: (none)
openai required streaming request events: started, delta x2, completed (+9 raw)
echo   auto     no request        events: started, delta, completed
echo   required refused: Model provider echo does not support streaming.
```

### `ModelStreamEvent`

<!-- fields: ModelStreamEvent -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `kind` | `"model.stream.started"` \| `"model.stream.raw"` \| `"model.stream.delta"` \| `"model.stream.truncated"` \| `"model.stream.reasoning"` \| `"model.stream.tool_call_delta"` \| `"model.stream.tool_call"` \| `"model.stream.handoff"` \| `"model.stream.learning_signal"` \| `"model.stream.completed"` \| `"model.stream.retracted"` \| `"model.stream.failed"` | Yes | — | What happened: the stream `started`, a text `delta` or `reasoning` chunk arrived, a fragment of a tool call's arguments arrived (`tool_call_delta`), a `tool_call`, `handoff` or `learning_signal` was emitted, the call `completed` or `failed`, a `raw` provider chunk arrived, or a draft was `retracted` (possibly before its content was published). |
| `gatewayEvidence` | `OneKeyGatewayEvidence` | No | — | Initial one-key headers on the physical started event, retained on failure after partial output/cancellation. |
| `content` | `string` \| `ContentPart[]` | No | — | The chunk of answer text (or content parts) on `delta` events, or of reasoning text on `reasoning` events. |
| `toolCall` | [`ToolCall`](messages-and-multimodal.md#message) | No | — | The tool call on `model.stream.tool_call` events. |
| `toolCallDelta` | `ToolCallDelta` | No | — | The argument fragment on `model.stream.tool_call_delta` events. |
| `handoff` | `HandoffRequest` | No | — | The handoff request on `model.stream.handoff` events. |
| `learningSignal` | `LearningSignal` | No | — | The learning signal on `model.stream.learning_signal` events. |
| `response` | [`ModelResponse`](models-and-providers-options.md#modelresponse) | No | — | Response on `model.stream.completed`. A held runtime stream projects checked terminal content, optional usage and decline kind/providerReason only; its earlier tool presentation contains empty content and calls with id/name/arguments only. Standalone/ungated streams retain the provider response. |
| `raw` | `unknown` | No | — | The provider's unparsed chunk on `model.stream.raw` events. |
| `error` | `string` | No | — | The error message on `model.stream.failed` events. |
| `metadata` | `JsonObject` | No | — | Extra data about the event, such as `fallback: true` when a provider without streaming answered in one piece, or the turn and reason of a `retracted` event. |

<!-- /fields -->

- **`kind`** says what happened. The kinds are listed in [Events](#events).
- **`gatewayEvidence`** is optional, transport-supplied one-key gateway evidence, not a setting to populate yourself or a billing decision. Direct-vendor events and the helper's initial pre-dispatch `started` event omit it. On the gateway route, a second `started` event at response headers carries `dispatched` (`true`, `false` or `"unknown"`) and available request ids. Read it when correlating gateway failures; absent or malformed dispatch headers mean `"unknown"`, not proof that no work ran. A later failed stream retains captured evidence, including after partial output or cancellation. Held runtime projections omit it.
- **`content`** is a piece of text on a `delta`, or a summary on a `reasoning` event. It may be content parts instead of a string.
- **`toolCall`** is a parsed tool call, on a `tool_call` event: its `id`, `name` and `arguments`.
- **`response`** is the provider response on an ungated `completed` event. With a runtime hold it is the terminal or tool-only projection described under [Publication after checks](#publication-after-checks).
- **`raw`** is one chunk of the vendor's stream, unparsed, on a `raw` event.
- **`error`** is the error message, on a `failed` event.
- **`handoff`** and **`learningSignal`** carry a handoff request or a learning signal, when a provider reports one as an event. No built-in provider does.
- **`metadata`** says where the event came from: the provider id, and the vendor API or event name.

<details><summary>Source</summary>

Event field: `packages/core/src/types.ts:790-791`. Gateway evidence shape and header parsing: `packages/core/src/one-key-gateway-evidence.ts:7-35`. Physical header event: `packages/core/src/models.ts:1424-1428`; initial lifecycle and retained failure evidence: `packages/core/src/streaming.ts:45-119`. Held projections: `packages/core/src/runtime-stream-hold.ts:54-84`.

</details>

### `CollectModelStreamOptions`

`collectModelStream(events, options)` folds a stream of events into one `ModelResponse`. A `model.stream.retracted` event discards everything gathered before it, so only the events after the last retraction make the response:

<!-- fields: CollectModelStreamOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `onEvent` | `(event: ModelStreamEvent) => Promise<void> \| void` | No | — | Called with each event, and awaited, before the event is collected. A handler that throws stops the collection. |
| `signal` | `AbortSignal` | No | — | Stops the collection when it fires: the next event rejects with the signal's reason (or an abort error). |
| `outputByteLimit` | `number` | No | — | Stops appending answer text once this many UTF-8 bytes are kept (a positive integer); later text is dropped. Memory only: the events still go to `onEvent` whole, and the caller's own cap decides what the answer is. Unset: nothing is dropped. |

<!-- /fields -->

- **`onEvent`** runs for each event before it is folded in, and is awaited. An error it throws rejects the call.
- **`signal`** stops the collection at the next event after it is aborted, with the signal's reason as the error.
- **`outputByteLimit`** stops appending streamed text deltas once that many UTF-8 bytes are kept, dropping later text on code-point boundaries and resetting on `model.stream.retracted`. Unset by default (all text is kept); pass an own positive safe integer to bound memory in standalone stream collection. It does not filter `onEvent` or cap a delta-free `completed` response, and inherited or invalid values are ignored without throwing.

<!-- include: examples/docs/components/streaming/options/CollectModelStreamOptions/abort.ts#L3-L21 -->
```ts
import { collectModelStream, type ModelStreamEvent } from "@omega/core";

export async function main(events: AsyncIterable<ModelStreamEvent>, maxDeltas: number) {
  const controller = new AbortController();
  const seen: string[] = [];
  try {
    await collectModelStream(events, {
      signal: controller.signal, // (1)
      onEvent: (event) => { // (2)
        seen.push(event.kind);
        const deltas = seen.filter((kind) => kind === "model.stream.delta").length;
        if (deltas >= maxDeltas) controller.abort(new Error("enough text"));
      }
    });
    return { seen, stopped: null };
  } catch (error) {
    return { seen, stopped: (error as Error).message };
  }
}
```

<!-- annotations -->
1. The test aborts after two deltas of three: `collectModelStream` rejects with `enough text` before it reads the third.
2. Sees each event before it is folded in.

<details><summary>Source</summary>

Hold selection, provisional context, retraction and resume: `packages/core/src/runtime.ts:5636-5668`. Middleware and terminal selection: `packages/core/src/runtime.ts:6000-6019`, `packages/core/src/runtime.ts:6040-6041`. Output checks, qualification and release: `packages/core/src/runtime.ts:9664-9702`, `packages/core/src/runtime.ts:9789-9806`. Projection and output-stage selection: `packages/core/src/runtime-stream-hold.ts:14-98`. Transport modes: `packages/core/src/runtime.ts:1820-1827`. Verifier opt-out: `packages/core/src/runtime.ts:1505-1515`, `packages/core/src/runtime.ts:4174-4181`. The callback type and its context: `packages/core/src/runtime.ts:1085-1110`, `packages/core/src/types.ts:1703-1746`. Handoff hops: `packages/core/src/framework.ts:658-664`, `packages/core/src/framework.ts:1928-1932`. The event type: `packages/core/src/types.ts:772-810`. `collectModelStream`: `packages/core/src/streaming.ts:26-38`, `packages/core/src/streaming.ts:243-357`.

</details>

## Events

The table describes the provider event path used by standalone helpers and runtime callbacks without a hold. A successful call starts with `started` and ends with `completed`. Held runtime callbacks instead receive the projections in [Publication after checks](#publication-after-checks), not every event below.

| `kind` | Carries | When |
| --- | --- | --- |
| `model.stream.started` | `metadata.providerId` | Once per model call, first. The runtime adds it |
| `model.stream.raw` | `raw`: one chunk of the vendor's stream | Each chunk, from the HTTP providers |
| `model.stream.delta` | `content`: a piece of visible text | As the model writes. Join them for the call's text |
| `model.stream.truncated` | `metadata`: `{ limitBytes, turn }`, no text | The answer reached the run's `outputTruncation` byte limit. Stop showing new text for that turn: no `delta` or `raw` event follows for that model attempt, and `completed` carries the capped text |
| `model.stream.reasoning` | `content`: thinking text or a thinking summary | From `createVertexGeminiStreamingProvider` and `AnthropicMessagesProvider`. Kept apart from the answer |
| `model.stream.tool_call_delta` | `toolCallDelta`: `{ index, id?, name?, argumentsDelta }` | As the model writes a tool call's arguments, from the Chat Completions, Responses and Anthropic providers. Join the `argumentsDelta` of one `index`; it is JSON only once the call is whole |
| `model.stream.tool_call` | `toolCall`: `{ id, name, arguments }` | Once per tool call, parsed. This is the call that runs |
| `model.stream.handoff` | `handoff` | When a provider reports a handoff this way |
| `model.stream.learning_signal` | `learningSignal` | When a provider reports one this way |
| `model.stream.completed` | `response`: the whole `ModelResponse` | Once per model call, last |
| `model.stream.retracted` | `metadata`: `{ turn, reason, verdict }` (runtime discard) or `{ routerId, providerId, reason }` (a `modelRouter` with `streamLive: true`), no text | Drop any draft for that turn or route. Completion-only drafts can be live; a held turn may be discarded without ever showing its content |
| `model.stream.failed` | `error` | The provider's stream threw; the call then fails |

<details><summary>Source</summary>

Event fields and kinds: `packages/core/src/types.ts:735-816`. Standalone lifecycle and failures: `packages/core/src/streaming.ts:45-151`. Reasoning events: `packages/core/src/vertex-gemini-stream.ts:321-323`, `packages/core/src/models.ts:6466-6475`. Live-router retraction and buffered routing: `packages/core/src/framework.ts:4553-4615`.

</details>

## Which providers stream

| Provider | Streams | Notes |
| --- | --- | --- |
| `openai:` and `structuredResponsesModel` | yes | Text, tool-call argument fragments, tool calls and usage |
| `anthropic:` and `AnthropicMessagesProvider` | yes | Text, tool-call argument fragments and tool calls. With thinking on, thinking text arrives as `model.stream.reasoning`; redacted thinking is not shown |
| `google:` and the other Chat Completions routes, `chatCompletionsModel` | yes | Text, tool-call argument fragments and tool calls. Asks for usage on the stream unless `streamOptions` is `null` |
| `createVertexGeminiStreamingProvider` | yes, token by token | Thinking summaries arrive as `model.stream.reasoning` |
| `createVertexGeminiProvider` | yes | Text and tool calls through Vertex AI's OpenAI-compatible endpoint, which streams as the model writes (measured 2026-10-09) |
| `modelRouter` | collected per route | Each route's stream is collected before any of it is passed on |
| `createRetryingModelProvider` | when the inner provider does | A transient drop after reasoning alone may be retried once; not after text or a tool call starts |
| `echoModel` and the default `echo` | no | Without a hold, the callback receives synthetic `started`, a nonempty whole-answer `delta`, and `completed`; a hold publishes only the post-check projection |

`isStreamingModelProvider(provider)` tells you whether a provider has `stream()`.

<details><summary>Source</summary>

`packages/core/src/models.ts:1389-1420`, `packages/core/src/models.ts:2989-3143`, `packages/core/src/models.ts:4916-4999`, `packages/core/src/vertex-gemini-stream.ts:1-8`, `packages/core/src/vertex-gemini-stream.ts:289-342`, `packages/core/src/framework.ts:4541-4645`, `packages/core/src/model-retry.ts:534-587`, `packages/core/src/streaming.ts:40-43`.

</details>

## Stream without an agent

`streamModelResponse(provider, request)` streams one model call. `collectModelStream` folds the events into one response and hands each to `onEvent` on the way. These helpers do not apply runtime verification or output guardrails. The runtime uses them internally, adding its callback hold separately:

<!-- include: examples/docs/components/streaming/stream-one-call.ts#L3-L34 -->
```ts
import {
  collectModelStream,
  createProviderFromModel,
  isStreamingModelProvider,
  modelStreamEventToJson,
  streamModelResponse,
  type ModelRequest
} from "@omega/core";

export async function main(log: (line: string) => void = console.log) {
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const request: ModelRequest = {
    agent: { id: "writer", name: "Writer", instructions: "", model: provider.id },
    messages: [
      { role: "system", content: "Answer in one sentence." },
      { role: "user", content: "What is the capital of Portugal?" }
    ],
    tools: [],
    modalities: ["text"]
  };
  log(`streams natively: ${isStreamingModelProvider(provider)}`); // (1)

  const response = await collectModelStream(streamModelResponse(provider, request), { // (2)
    onEvent: (event) => {
      if (event.kind === "model.stream.raw") return;
      const { metadata, ...summary } = modelStreamEventToJson(event); // (3)
      log(JSON.stringify(summary));
    }
  });
  log(`content: ${response.content}`); // (4)
  return response;
}
```

<!-- annotations -->
1. `true` when the provider has `stream()`.
2. `started` first, then the provider's own events.
3. `modelStreamEventToJson` summarises an event for a trace: text becomes its length, and a tool call keeps its argument names but not their values.
4. The deltas, joined.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/streaming/stream-one-call-output.ts -->
```text
streams natively: true
{"kind":"model.stream.started"}
{"kind":"model.stream.delta","content":{"type":"text","length":21}}
{"kind":"model.stream.delta","content":{"type":"text","length":13}}
{"kind":"model.stream.completed","response":{"content":{"type":"text","length":34},"hasToolCalls":false,"hasHandoff":false,"learningSignals":0,"hasRaw":true}}
content: Lisbon is the capital of Portugal.
```

For a provider without `stream()`, `streamModelResponse` makes one `generate()` call and yields `started`, then a single `completed` event marked `metadata.fallback: true`.

<details><summary>Source</summary>

`packages/core/src/streaming.ts:40-151`, `packages/core/src/streaming.ts:390-445`, `packages/core/src/streaming.ts:488-501`.

</details>

## Write a streaming provider

Give a provider you write a `stream()` method, and the runtime uses it. Yield `delta` events, then one `completed` event with the whole response:

<!-- include: examples/docs/components/streaming/own-stream.ts#L3-L36 -->
```ts
import { messageToText, runAgent, type ModelProvider, type ModelRequest } from "@omega/core";

const reply = (request: ModelRequest) =>
  `You said: ${messageToText(request.messages.at(-1))}`;

export const typist: ModelProvider = {
  id: "typist",
  supports: ["text"],
  async generate(request) {
    return { content: reply(request) };
  },
  async *stream(request) { // (1)
    const words = reply(request).split(" ");
    for (const [index, word] of words.entries()) {
      yield { kind: "model.stream.delta", content: index === 0 ? word : ` ${word}` }; // (2)
    }
    yield { kind: "model.stream.completed", response: { content: words.join(" ") } }; // (3)
  }
};

export async function main(write: (text: string) => void = (text) => process.stdout.write(text)) {
  return runAgent(
    { name: "Echoer", instructions: "Repeat.", model: typist.id },
    "hello streaming world",
    {
      providers: [typist],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta") write(String(event.content));
        }
      }
    }
  );
}
```

<!-- annotations -->
1. An async generator. The runtime calls it instead of `generate()` unless `streaming` is `"off"`.
2. With no verifier/output-check hold, each delta reaches the callback as it is yielded.
3. `completed` carries what the call answered. Tool calls and usage go in `response` too.

Run against `typist`, the callback receives one delta per word:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/streaming/own-stream-output.ts -->
```text
delta "You"
delta " said:"
delta " hello"
delta " streaming"
delta " world"
answer: You said: hello streaming world
```

The runtime adds `model.stream.started` before your first event, and builds the call's response from your events:

- The deltas, joined, are the text. The `completed` response's `content` counts only when you yield no deltas.
- Yield tool calls as `tool_call` events, in `completed.response.toolCalls`, or both. A call repeated with the same `id` is kept once.
- `usage` and `decline` come only from the `completed` response. `raw` is the last `raw` chunk, unless the `completed` response has its own.
- A `model.stream.failed` event fails the call once the stream ends. If `stream()` throws, the runtime yields one for you.

<details><summary>Source</summary>

`packages/core/src/streaming.ts:45-120`, `packages/core/src/streaming.ts:249-357`, `packages/core/src/streaming.ts:459-465`.

</details>

## Send the stream to a browser

A browser reads a stream as server-sent events. This handler writes each text delta as an `event: delta` line, then the whole answer as `event: done`:

<!-- include: examples/docs/components/streaming/to-browser.ts#L3-L38 -->
```ts
import { createServer, type Server } from "node:http";
import { runAgent } from "@omega/core";

export function chatServer(): Server {
  return createServer(async (req, res) => {
    const site = req.headers["sec-fetch-site"];
    if (site === "cross-site" || site === "same-site") return void res.writeHead(403).end(); // (1)
    const question = new URL(req.url ?? "/", "http://localhost").searchParams.get("q") ?? "";
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); // (2)
    const send = (event: string, data: unknown) =>
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const stop = new AbortController();
    res.on("close", () => stop.abort()); // (3)
    try {
      const result = await runAgent(
        { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
        question,
        {
          run: {
            signal: stop.signal,
            onModelStreamEvent: (event) => {
              if (event.kind === "model.stream.delta" && typeof event.content === "string") {
                send("delta", event.content); // (4)
              }
            }
          }
        }
      );
      send("done", { content: result.content, usage: result.usage }); // (5)
    } catch (error) {
      if (!stop.signal.aborted) send("error", { message: (error as Error).message }); // (6)
    }
    res.end();
  });
}
```

<!-- annotations -->
1. Over https or on 127.0.0.1, a browser says which site a request comes from, so another site's page is refused. Over plain http the header is missing: put the route behind your sign-in.
2. The server-sent events content type, which a browser's EventSource reads.
3. A closed connection aborts the run, and the abort cancels the model request.
4. One event per piece of text.
5. The collected answer and its usage, once the run is over.
6. A vendor error reaches the browser as an event, since the status line is already sent.

Against a recorded OpenAI stream, the browser receives this body:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/streaming/to-browser-output.ts -->
```text
content-type: text/event-stream

event: delta
data: "Lisbon is the capital"

event: delta
data: " of Portugal."

event: done
data: {"content":"Lisbon is the capital of Portugal.","usage":{"inputTokens":50,"outputTokens":10,"totalTokens":60}}
```

The test reads the stream over a real socket: two `delta` events, then `done` with the answer and `{ inputTokens: 50, outputTokens: 10, totalTokens: 60 }`. It also closes the connection after the first delta and checks that the vendor request was aborted.

<details><summary>Source</summary>

The run's signal is selected at `packages/core/src/runtime.ts:2825-2826` and attached to the model request at `packages/core/src/runtime.ts:5490`. Stream iteration checks cancellation at `packages/core/src/streaming.ts:66-81`. The HTTP providers combine the signal with their own idle limit and wall clock: `packages/core/src/model-call-deadline.ts:78-329`.

</details>

## Stream tokens from teams and nested agents

A run's `onModelStreamEvent` also hears the model tokens of agents that run inside it: the child of an agent used as a tool (`createAgentTool`), and the members of a Society or a named team. A forwarded event keeps its shape. Its `context.ns` names where it came from, outermost first, and the run's own tokens have no `ns`.

| Who wrote the token | `context.ns` on `onModelStreamEvent` | `path` on a `streamWorkflow` `messages` chunk |
| --- | --- | --- |
| The run's own agent | absent | `[]` for a top-level step |
| An agent step inside the nested workflow step `inner` | absent | `["inner"]` |
| The child of the agent-as-tool call `call_1` | `["tool:call_1"]` | `[...stepPath, "tool:call_1"]` |
| The Society or named-team member `planner` | `["member:planner"]` | `[...stepPath, "member:planner"]` |
| A member of a named team called through `namedTeamTools` as `call_2` | `["tool:call_2", "member:planner"]` | `[...stepPath, "tool:call_2", "member:planner"]` |

- **Society.** `onMemberEvent` gets `member.delta` for each member model call: the subtask owner, peer replies, review revisions, `ask_member` and `delegate_to_member` answers, the integrator and fix rounds. `callKind` says which (`"subtask"`, `"peer"`, `"review"`, `"ask"`, `"integrate"` or `"fix"`), with `turn` and `model`. A `workerExecutor` may call the `onModelStreamEvent` it receives to stream its own tokens the same way.
- **Named teams.** `runNamedTeam(teamId, task, { onModelStreamEvent })` hears each member's events with `context` `{ turn, model, ns }` and `ns` `["member:<memberId>", ...]`.
- **Studio.** The Calls panel and the stream modes API (`messages` frames with the full `ns`) show nested and member tokens under their node. The chat bubble shows the top-level reply only.
- **What is not forwarded.** Synthetic events from a provider without `stream()`, and anything from a run nobody listens to: without a listener, a run emits the same events as before. A listener that throws on a forwarded event does not fail the child run.
- **Where the text goes.** Token text travels on the stream only. Traces, journals, receipts and `phaseTrace` carry kinds and lengths, and `runSocietyTree`'s `agent.task.progress` carries `{ memberId, subtaskId, length }`.

<details><summary>Source</summary>

The forward and its namespace: `packages/core/src/model-stream-forward.ts:26-44`. A run installs it around each tool call (`packages/core/src/runtime.ts:7386`), skips synthetic events and ignores a listener that throws (`packages/core/src/runtime.ts:13627-13637`). The agent-as-tool segment: `packages/core/src/agent-as-tool.ts:384-392`. The workflow step's path: `packages/core/src/workflow.ts:2641`. Society `member.delta` and its `callKind`: `packages/core/src/society-runtime.ts:2134`, `packages/core/src/society-runtime.ts:8551-8574`; the tree's progress record: `packages/core/src/society-tree.ts:582`. Named teams: `packages/core/src/named-team.ts:366-374`, and as a tool `packages/core/src/named-team-tools.ts:216-226`. The chat bubble rule: `packages/studio-protocol/src/chat.ts:241`.

</details>

## How it behaves under failure

- **The provider's stream throws.** Without a hold, `model.stream.failed` carries the message. A held callback forwards neither that event nor the candidate; handle the rejected run instead. The run fails unless something retries it. `createRetryingModelProvider` retries only when the provider fails before yielding text or a tool call. A hold does not change that rule.
- **The vendor's stream stops before its end.** A stream that ends without its wire's end-of-answer signal (a dropped connection, a proxy timeout) throws `ModelStreamInterruptedError`, code `MODEL_STREAM_INTERRUPTED`, instead of returning the text so far. If the stream showed only reasoning, the retry wrapper may send one replacement. The first attempt’s reasoning stays visible; leading reasoning from the replacement is suppressed. Before any output, retrying this interruption still requires `retry: { isAdditionalReplaySafe: isModelStreamInterruptedError }`. Either replay can be billed twice. An unrecovered interruption reaches the trace as `model.stream.failed`, and a `modelRouter` can move to the next route.
- **The end-of-answer signals** every built-in provider waits for: Anthropic's `message_stop` (or a `message_delta` with a `stop_reason`), a Chat Completions `finish_reason` or `[DONE]`, the Responses API's `response.completed`, a Gemini `finishReason`, an Ollama line with `done: true`, Cohere's `message-end` and Bedrock's `messageStop`.
- **The vendor sends an error part-way.** Anthropic's `event: error`, a Gemini `{ error }` chunk, an OpenRouter chunk with a top-level `error` and an SAP AI Core `error` event each throw `ModelProviderHttpError` with the status they name. Anthropic's `overloaded_error` is a `529` and its `rate_limit_error` a `429`; OpenRouter's status is its `code`, even beside `finish_reason: "error"`. A refusal (`429`, `529`, `502`, `503`, `504`) that arrives before any text is sent again by the default retry; after text, the call fails.
- **Your callback throws.** The error rejects the run. Catch errors inside the callback when a display problem must not stop the agent:

<!-- include: examples/docs/components/streaming/safe-handler.ts#L3-L21 -->
```ts
import { runAgent, type ModelStreamEvent } from "@omega/core";

export async function main(render: (event: ModelStreamEvent) => void) {
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    {
      run: {
        onModelStreamEvent: (event) => {
          try {
            render(event); // (1)
          } catch (error) {
            console.error(`render failed: ${(error as Error).message}`); // (2)
          }
        }
      }
    }
  );
}
```

<!-- annotations -->
1. Your rendering code, which may throw.
2. Logged, and the run goes on.

With a renderer that throws on every delta, the run still answers:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/streaming/safe-handler-output.ts -->
```text
stderr: render failed: screen gone
stderr: render failed: screen gone
answer: Lisbon is the capital of Portugal.
```

- **Your callback is slow.** The runtime awaits it. A slow callback slows live collection without a hold, or publication after checks with a hold.
- **The run is aborted.** An aborted `signal` stops the stream at the next event.
- **`streaming: "required"` with a provider that cannot stream** throws before the provider is called.

<details><summary>Source</summary>

Stream failures and cancellation: `packages/core/src/streaming.ts:56-151`. Stream retry boundary: `packages/core/src/model-retry.ts:534-587`. Required streaming support: `packages/core/src/runtime.ts:10565-10567`. Held failure events remain private: `packages/core/src/runtime-stream-hold.ts:28-31`. The end-of-answer checks: `packages/core/src/model-stream-integrity.ts:1-87`, `packages/core/src/models.ts:1468-1471`, `packages/core/src/models.ts:4864-4867`, `packages/core/src/vertex-gemini-stream.ts:329-332`, `packages/core/src/ollama-chat.ts:302`, `packages/core/src/cohere-chat.ts:185`, `packages/core/src/bedrock-provider.ts:268`. The mid-stream errors: `packages/core/src/model-stream-integrity.ts:154-262`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A verifier/output-check hold trades live answer deltas for post-check publication. Intermediate tool arguments are still presented before checks on the final answer; they are not verified answer text. Direct stream helpers and diagnostic hooks are outside this boundary.
> - A provider without `stream()`, such as echo, gives the ungated callback its nonempty answer in one `delta` after the call returns. A hold waits for checks as well; `streaming: "off"` emits no callback events.
> - A router normally collects a route before passing it on; `streamLive: true` can expose provisional route events. A runtime publication hold captures those events too.
> - Direct provider streams can include argument fragments and whole calls. A held runtime presents complete calls before dispatch, not raw argument fragments.
> - The served daemon cuts each agent step's answer at 256 KiB (262,144 UTF-8 bytes) by default, unless the step's agent spec sets its own `outputTruncation`, and marks it `outputTruncation.reason: "byte_limit"`. Raise the limit with `OMEGA_OUTPUT_TRUNCATION_BYTES`, or disable it with `0` or `off`.
> - In the library, set `outputTruncation` to opt in. `final_answer` tool arguments and native-path `runJson` replies are not cut ([Byte cap on the native path](structured-output.md#byte-cap-on-the-native-path)). The cap is not redaction: it does not limit stored data, checkpoints (including `pause_turn` replay blocks), traces or provider logs.
> - Runtime provider-stream traces summarize content before the hold. Metadata and errors remain diagnostic data, not sanitized answer output. Synthetic events and held projections add no runtime stream traces. `onModelResponse` also stays outside the publication boundary.

<details><summary>Source</summary>

Generate-only lifecycle: `packages/core/src/runtime.ts:10765-10822`. Tool presentation and terminal projection: `packages/core/src/runtime-stream-hold.ts:54-84`. Provider-stream tracing precedes the hold: `packages/core/src/runtime.ts:10732-10742`. Content and argument summaries: `packages/core/src/streaming.ts:390-445`, `packages/core/src/streaming.ts:488-501`. Router buffering and live routes: `packages/core/src/framework.ts:1647-1657`.

</details>

## Related

<!-- cards cols=2 -->
- [Stream tokens](../how-to/models/stream-tokens.md): the task, step by step.
- [Events and hooks](events-and-hooks.md): the other run events you can watch.
- [Cookbook 06](../../../examples/cookbook/06-streaming-agent/README.md): a streaming agent, native Vertex AI thinking summaries, and the helpers without an agent.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Structured output](structured-output.md): `runJson` streams through the same callback.
- [Model provider options](models-and-providers-options.md): the stream options of each provider.
- [Observability](../production/observability.md): where the trace copy of each event goes.
<!-- /cards -->
