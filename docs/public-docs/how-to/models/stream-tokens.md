# Stream tokens
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm2/stream-tokens.ts -->

Show a run's answer while the model writes it, with a line for each tool call and each tool that finishes.

## When to use

- **A terminal or chat UI must show progress.** Print text as it arrives ([steps](#steps)).
- **Long runs with tools.** A line per tool call and finish ([Watch tools finish](#watch-tools-finish)).
- **A browser page.** Send the same events over SSE ([Stream events to a browser](../deploy/stream-events-to-a-browser.md)).

<details><summary>Source</summary>

The live test runs both handlers on Gemini 3.5 Flash through Vertex AI's native streaming route: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/hm2/stream-tokens.live.test.ts`. CI does not run it. Recorded: `[calls get_weather {"city":"Lisbon"}]`, `[get_weather done]`, then "Today in Lisbon, it is sunny with a temperature of 24 degrees." in 2 pieces. The OpenAI command below runs in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **Your code needs the whole answer first,** such as JSON to parse ([Get typed JSON](get-typed-json.md)).
- **Batch jobs nobody watches.** Read `result.content` at the end ([Run background jobs](../workflows/run-background-jobs.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- An OpenAI key in `OPENAI_API_KEY` for a real run. The check below needs none.
- Read [Streaming](../../components/streaming.md) for the event kinds and which providers stream.

## Steps

<!-- steps -->
### Write the stream handler

With streaming enabled, `onModelStreamEvent` receives live events without an output-stage check or active final-answer verifier. Otherwise, tool calls arrive before dispatch and terminal text after [checks](../../components/streaming.md#publication-after-checks). Write each delivered text delta, give each tool call a line, and end the line when the call completes.

<!-- include: examples/docs/how-to/models/hm2/stream-tokens.ts#L3-L24 -->
```ts
import {
  runAgent,
  teeWithDefaultTraceEgress,
  tool,
  type RuntimeModelStreamEventHandler,
  type TraceEvent
} from "@omega/core";

export function streamToTerminal(write: (text: string) => void): RuntimeModelStreamEventHandler {
  let midLine = false;
  return (event) => {
    if (event.kind === "model.stream.delta" && typeof event.content === "string") {
      write(event.content); // (1)
      midLine = true;
    } else if (event.kind === "model.stream.tool_call" && event.toolCall !== undefined) {
      write(`[calls ${event.toolCall.name} ${JSON.stringify(event.toolCall.arguments)}]\n`); // (2)
    } else if (event.kind === "model.stream.completed" && midLine) {
      write("\n"); // (3)
      midLine = false;
    }
  };
}
```

<!-- annotations -->
1. A piece of the answer. Written in order, the deltas spell the whole text.
2. The tool call the model asked for, whole. Before it, the Chat Completions, Responses and Anthropic providers send the argument text in pieces as `model.stream.tool_call_delta` events (`toolCallDelta.argumentsDelta`); Gemini and Vertex AI send each call whole, with no deltas. This handler ignores the pieces and prints the whole call.
3. Successful live calls end with `model.stream.completed`, without an output-stage check or active final-answer verifier. Held calls follow [publication rules](../../components/streaming.md#publication-after-checks).

### Watch tools finish

Tool results are not stream events: the runtime records them as `tool.finished` trace events. A trace sink sees them in run order, between the model's turns.

<!-- include: examples/docs/how-to/models/hm2/stream-tokens.ts#L26-L35 -->
```ts
export function toolsToTerminal(write: (text: string) => void) {
  return teeWithDefaultTraceEgress({ // (1)
    record(event: TraceEvent) {
      if (event.kind === "tool.finished") {
        const status = event.data.ok === true ? "done" : "failed";
        write(`[${String(event.data.name)} ${status}]\n`); // (2)
      }
    }
  });
}
```

<!-- annotations -->
1. A sink you pass replaces the default one. `teeWithDefaultTraceEgress` keeps the trace file or OpenTelemetry export your environment configures beside it.
2. `tool.finished` carries the tool's `name` and `ok`, not its output.

### Pass both to the run

<!-- include: examples/docs/how-to/models/hm2/stream-tokens.ts#L37-L61 -->
```ts
const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main(write: (text: string) => void = (text) => process.stdout.write(text)) {
  return runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    {
      streaming: "required", // (1)
      trace: toolsToTerminal(write), // (2)
      run: { onModelStreamEvent: streamToTerminal(write) } // (3)
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Refuse a provider that cannot stream instead of answering in one piece. The default, `"auto"`, streams when the provider can, and otherwise gives the handler the whole answer as one `delta` after the call returns.
2. `trace` is an option of `runAgent` and `createOmega`.
3. `run` holds the per-call options that `runAgent` passes to `app.run`.
<!-- /steps -->

<details><summary>Source</summary>

Provider-stream tracing: `packages/core/src/runtime.ts:10664-10670`. Hold selection and terminal release: `packages/core/src/runtime.ts:5601-5604`, `packages/core/src/runtime.ts:9749-9753`. Required streaming support: `packages/core/src/runtime.ts:10497-10499`. Run option forwarding: `packages/core/src/framework.ts:2987-3006`. `tool.finished` and its fields: `packages/core/src/runtime.ts:8550-8559`. `teeWithDefaultTraceEgress`: `packages/core/src/default-trace-sink.ts:407-422`. The `"auto"` default, and a `trace` sink replacing the default one: `packages/core/src/runtime.ts:2399`, `packages/core/src/runtime.ts:2376-2378`.

</details>

## Check that it works

> [!CAUTION]
> When you run the file with your key, it calls OpenAI, and your account is billed for two model calls.

<!-- verified-by: examples/docs/how-to/models/hm2/stream-tokens.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
node --import tsx examples/docs/how-to/models/hm2/stream-tokens.ts
```

In CI, the same file runs on recorded OpenAI stream replies, and the terminal shows this:

<!-- verified-by: examples/docs/how-to/models/hm2/stream-tokens.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/stream-tokens-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/stream-tokens-check.ts -->
```text
[calls get_weather {"city":"Lisbon"}]
[get_weather done]
In Lisbon today it is sunny and 24 degrees.
(the answer arrived in 2 pieces)
```

The first model call streams only a tool call. The runtime runs the tool, and the second call streams the answer. A terminal shows the answer growing; a real model usually sends many more pieces than the recording's two. `runAgent` still resolves to the whole `RunOutput` when the run ends.

## Variations

<!-- tabs -->
<!-- tab: A web UI -->
Send each delta to the browser as a server-sent event instead of writing it to the terminal, and end with the whole answer. [Send the stream to a browser](../../components/streaming.md#send-the-stream-to-a-browser) shows a tested handler, and [Stream events to a browser](../deploy/stream-events-to-a-browser.md) the task end to end.
<!-- tab: Another vendor -->
The handlers work with every provider that has a `stream()` method: `openai:`, `anthropic:`, `google:` and the other Chat Completions routes, and local servers. The table in [Which providers stream](../../components/streaming.md#which-providers-stream) lists them. On Vertex AI, use `createVertexGeminiStreamingProvider` for text as it is written.
<!-- tab: Thinking summaries -->
`createVertexGeminiStreamingProvider` also sends Gemini's thinking summaries as `model.stream.reasoning` events, kept apart from the answer. Add a branch for that kind to show them in another style. The Chat Completions routes send a `reasoning_content` or `reasoning` delta the same way.
<!-- tab: One model call in a loop -->
To read one model call in a `for await` loop, without an agent run, iterate `streamModelResponse(provider, request)`. It yields the same events, starting with `model.stream.started`. See [Stream without an agent](../../components/streaming.md#stream-without-an-agent).
<!-- /tabs -->

> [!WARNING]
> **Limits.**
> - In `auto` mode, generate-only providers send synthetic lifecycle events without a hold. A hold publishes the publication projection without synthetic flags ([publication rules](../../components/streaming.md#publication-after-checks)).
> - The runtime awaits handlers during live collection, or during publication when a hold applies.

<details><summary>Source</summary>

Providers yield each tool call after the vendor's stream has ended: `packages/core/src/models.ts:1457-1477`, `packages/core/src/models.ts:2944-2957`. Only the native Vertex AI provider emits reasoning events: `packages/core/src/vertex-gemini-stream.ts:320-323`. `streamModelResponse` is an async generator that yields `model.stream.started`, then the provider's events: `packages/core/src/streaming.ts:45-151`.

</details>

## If something goes wrong

- `Model provider <id> does not support streaming.`: the provider has no `stream()`, and `streaming` is `"required"`. Use a provider that streams, or drop `"required"` to accept an answer in one piece.
- An error thrown inside your handler fails the run. Catch it in the handler when a display problem must not stop the agent; see [How it behaves under failure](../../components/streaming.md#how-it-behaves-under-failure).
- A vendor error such as `Model provider openai:gpt-4o-mini failed: 401 …` ends the stream and the run. See [Model provider openai:gpt-4o-mini failed: 401](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-401).

## Related

<!-- cards -->
- [Streaming](../../components/streaming.md): every event kind, the `streaming` modes, and streaming without an agent.
- [Events and hooks](../../components/events-and-hooks.md#trace-sinks): trace sinks and the other run events.
- [Cookbook 06](../../../../examples/cookbook/06-streaming-agent/README.md): a streaming agent, with Gemini's thinking summaries on Vertex AI.
<!-- /cards -->
