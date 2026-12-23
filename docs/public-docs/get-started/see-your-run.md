# See your run
<!-- page: type=tutorial status=ready evidence=ci-replay -->

Every run leaves two records: the result that `runAgent` returns, and the trace events the runtime writes as it goes. Read both for the quickstart run, then watch runs from a browser in the local web console.

## What you'll build

Three views of a run of the quickstart agent: its trace written to a file, its result read in code, and a chat in the local web console. With the recorded replies of the quickstart, the result reads:

<!-- output-of: node --import tsx examples/docs/get-started/read-result-no-key.ts -->
```text
agent: weather-helper
answer: In Lisbon today it is sunny and 24 degrees.
tool result: get_weather ok=true {"city":"Lisbon","forecast":"sunny, 24 degrees"}
messages: system, user, assistant, tool, assistant
usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120}
trace: 33 events for this run, run.started to run.finished
```

<!-- learn -->
- What a trace event holds, and what it leaves out
- What the result of a run holds, and how its `traceId` links it to its events
- What the local web console shows, and what it does not
<!-- /learn -->

Level: first steps. Uses: [Observability](../production/observability.md), [Events and hooks](../components/events-and-hooks.md), [Local web console](../deploy/web-gui.md).

## When to use

- **You want a file of what a run did, with no code change.** See [step 1](#1-write-the-trace-to-a-file).
- **Your code must read a run's answer, tool calls or usage.** See [step 3](#3-read-the-result).
- **You want to try an agent from a browser on your own machine.** See [step 4](#4-open-the-local-web-console).

## When not to use

- **You need the traces of a deployed service in your tracing backend.** Export them with OpenTelemetry: [Observability](../production/observability.md).
- **Several people need to see the runs.** The console serves only your machine, and signs in only the browser that opens the address it prints. Send traces to a shared backend instead: [Observability](../production/observability.md).

## Before you start

- The [Quickstart](quickstart.md), up to a built checkout. Its clone needs read access to the repository, its first install and build take about 5 minutes, and corepack's download prompt needs the answer `Y`. You only need an API key when you reach [Run it on a real model](#run-it-on-a-real-model).

Run it from your checkout: the files are in [`examples/docs/get-started/`](../../../examples/docs/get-started), and every command runs from the repository root.

## 1. Write the trace to a file

`OMEGA_TRACE_FILE` makes any process write its trace events to a JSON file, with no change to the code. `show-trace.ts` prints the newest run in the file, without the events for each streamed chunk:

For automatic tracing, see [Automatic trace export policy](../production/observability.md#automatic-trace-export-policy).

<!-- verified-by: examples/docs/get-started/hello.test.ts -->
```bash
OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello-no-key.ts
node --import tsx examples/docs/get-started/show-trace.ts
```

**Checkpoint:**

<!-- output-of: OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello-no-key.ts > /dev/null && node --import tsx examples/docs/get-started/show-trace.ts -->
```text
run.started               agent weather-helper
agent.contract.evaluated
run.checkpointed
model.requested           turn 0, 1 tool
                          Provider defaults: priority tier
                          - Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults: { serviceTier: false }
model.responded           asks for a tool
tool.started              get_weather
tool.finished             get_weather ok=true
model.requested           turn 1, 1 tool
                          Provider defaults: priority tier
                          - Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults: { serviceTier: false }
model.responded           answers
run.finished              1 tool result(s)
```

Under a model call, the Provider defaults line names the defaults the provider turned on. One line per default says what it costs and how to turn it off, as `omega contract` prints them. A line also says when the provider left its server tools off because the agent lists no tools. Another says when the agent's own `providerDefaults` does not apply to a provider the app registered. `show-trace.ts` reads the file you name, else `OMEGA_TRACE_FILE`, else `.omega/hello-trace.json`. When it finds no run, it says which file it read.

The file appends: each run adds its events, and `show-trace.ts` prints only the newest. The sink keeps every event of the file in memory and writes each new one to the end of the file, so keep it for debugging, not as a feed.

<details><summary>Source</summary>

With no `trace` option and `OMEGA_TRACE_EXPORT_MODE` unset, the runtime writes to a `FileTraceSink` when `OMEGA_TRACE_FILE` is set (`packages/core/src/default-trace-sink.ts:260-300`). That sink reads the file once, keeps its events in memory, and appends each new event in place (`packages/core/src/file-trace-sink.ts:31-47`, `packages/core/src/file-trace-sink.ts:84-100`).

</details>

## 2. Read an event

Each event is `{ id, traceId, runId, kind, timestamp, data }`. What `data` holds depends on the kind:

| Kind | `data` |
| --- | --- |
| `run.started` | `agentId`, `sessionId`; `agentName` when the agent has its own `name`; `agentDescription` when it has its own non-empty `description`; `agentVersion` when the agent has a `version`; `promptVersionId`, `promptId` and `promptFingerprint` when it was built from a prompt version |
| `model.requested` | the model and provider, the turn, how many messages and tools the request carried |
| `model.responded` | the turn, whether the reply asked for a tool or a handoff, the vendor and model that answered, and any token counts, response id and finish reasons the provider reports; `timeToFirstChunkMs` when Omega measures the first streamed output ([Timing and cache](../production/observability.md#timing-and-cache)) |
| `tool.started`, `tool.finished` | the tool's name and call id; `tool.started` adds the tool's description and annotations when it has them; `tool.finished` adds `ok` and, for the executed call in this example, `durationMs` |
| `run.finished` | how many tool results, learning items and memories the run produced |

A [withdrawal refusal](../reference/file-formats/trace-file.md#tool-availability-trace-events) also records `tool.finished`, but with `data.ok: false` and `data.toolWithdrawn: true` and no `durationMs`. A nested call can be refused without a `tool.withdrawn` event.

The trace says that `get_weather` ran and succeeded. It does not hold the tool's arguments or its output: the test checks that the forecast appears in no event. Those are in the run's result.

## 3. Read the result

The result of `runAgent` holds the answer, every tool result, the whole conversation and the token usage. Its `traceId` finds the run's events in the sink the run wrote to:

<!-- include: examples/docs/get-started/read-result.ts#L2-L28 -->
```ts
import { InMemoryTraceSink, runAgent } from "@omega/core";
import { getWeather } from "./hello.ts";

export async function main() {
  const trace = new InMemoryTraceSink(); // (1)
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { trace }
  );
  console.log(`agent: ${result.agentId}`);
  console.log(`answer: ${result.content}`);
  for (const call of result.toolResults) {
    console.log(`tool result: ${call.name} ok=${call.ok} ${JSON.stringify(call.content)}`); // (2)
  }
  console.log(`messages: ${result.messages.map((message) => message.role).join(", ")}`);
  console.log(`usage: ${JSON.stringify(result.usage)}`);
  const events = await trace.list(result.traceId); // (3)
  const span = `${events[0]?.kind} to ${events.at(-1)?.kind}`;
  console.log(`trace: ${events.length} events for this run, ${span}`);
  return { result, events };
}
```

<!-- annotations -->
1. A sink you pass replaces the default one, so this run's events stay in memory, where `list` can read them.
2. `toolResults` keeps every tool call, failed ones included, with what the tool returned.
3. `list(traceId)` returns the events of one run.

<!-- verified-by: examples/docs/get-started/read-result.test.ts -->
```bash
node --import tsx examples/docs/get-started/read-result-no-key.ts
```

**Checkpoint:**

<!-- output-of: node --import tsx examples/docs/get-started/read-result-no-key.ts -->
```text
agent: weather-helper
answer: In Lisbon today it is sunny and 24 degrees.
tool result: get_weather ok=true {"city":"Lisbon","forecast":"sunny, 24 degrees"}
messages: system, user, assistant, tool, assistant
usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120}
trace: 33 events for this run, run.started to run.finished
```

Thirty-three events here, against ten in step 1: this listing keeps the streamed-chunk events that `show-trace.ts` leaves out. A plain run like this one has no receipts. Receipts come from governed processes, where a check the agent does not control decides whether a result counts: see [Ways to run an agent](ways-to-run.md).

## 4. Open the local web console

`omega web` serves a chat page on `127.0.0.1`. With no `--backend` it answers with the offline `echo` model:

<!-- verified-by: examples/cookbook/72-local-web-gui/index.test.mjs -->
```bash
mkdir -p .omega/web-demo
node packages/cli/dist/index.js web --port 8919 --workspace .omega/web-demo
```

```text title="Example output"
Omega Chat web GUI running at http://127.0.0.1:8919/?token=<token>  (Ctrl-C to stop)
  It opens once. Press Enter here for a new address.
```

Open the address it printed, with its token (yours differs each start), send a message, and open the traces view: it lists each run the console served, newest first. Stop the server with Ctrl-C. A second browser that opens the same address gets `403` with `this address was already used or has expired; press Enter in the terminal that runs omega web for a new one (with --token-file: send it SIGUSR2)`. The new address opens in that browser, and the server keeps its chats.

In a window 900 pixels wide or narrower, such as a 390-pixel phone, the tabs sit on their own row under the title, and that row scrolls sideways to reach Traces. [Cookbook 72](../../../examples/cookbook/72-local-web-gui/README.md) drives the same console from a test, including its traces view.

The console runs its own built-in agent and keeps its state in memory. It does not open trace files written by other processes, so it cannot show the run from step 1. Each address it prints holds a one-time token that signs in one browser, and it refuses requests without that session, whose host is not local, or that come from another site.

<details><summary>Source</summary>

The console answers `/api/traces` from the runs it served itself, newest first (`packages/cli/src/web-command.ts:576-580`).

</details>

## Run it on a real model

> [!CAUTION]
> These commands call the vendor with your key, and the vendor bills your account.

<!-- tabs sync=provider -->
<!-- tab: OpenAI -->
```text title="Not run by CI: calls OpenAI"
export OPENAI_API_KEY="<your OpenAI API key>"
OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello.ts
node --import tsx examples/docs/get-started/show-trace.ts
```
<!-- tab: Anthropic -->
```text title="Not run by CI: calls Anthropic"
export ANTHROPIC_API_KEY="<your Anthropic API key>"
OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello.ts anthropic:claude-sonnet-4-6
node --import tsx examples/docs/get-started/show-trace.ts
```
<!-- tab: Web console -->
```text title="Not run by CI: needs a stored credential"
node packages/cli/dist/index.js login openai --api-key
node packages/cli/dist/index.js web --backend openai --port 8919 --workspace .omega/web-demo
```
<!-- /tabs -->

A real model decides how many turns to take, so the number of events can differ from the recorded run, and the answer's wording will.

## What you learned

- `OMEGA_TRACE_FILE` records any run's trace events, and each event names its run and its kind.
- The trace records what happened, not the tool's arguments or output. The result holds those.
- The result's `traceId` finds the run's events. Receipts come from governed processes, not plain runs.
- `omega web` shows the runs it serves itself, on your machine only.

## Next steps

<!-- cards cols=3 icons=eye,bolt,receipt -->
- [Observability](../production/observability.md): Sinks, OpenTelemetry export, and reading traces back.
- [Events and hooks](../components/events-and-hooks.md): React to events while the run is going.
- [Receipts and evidence](../concepts/receipts-and-evidence.md): What a receipt proves, and who records it.
<!-- /cards -->

