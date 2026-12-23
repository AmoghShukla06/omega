# Stream events to a browser
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/stream-events-to-a-browser.ts applies-to=sdk -->

Send what an agent run is doing to a browser as server-sent events, so a web page can show the tools the agent calls and the answer as it is written.

## When to use

- **A web page must show progress** while the agent works ([steps](#steps)).
- **The page should show each tool the agent calls** ([Run the agent and forward what it does](#run-the-agent-and-forward-what-it-does)).
- **A full chat app** with threads and a Stop button ([Build a web chat app](../../tutorials/web-chat-app.md)).

<details><summary>Source</summary>

The live test serves the page's SSE writer and runs its `ask()` and `readEvents()` in a real Chromium, with the agent on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs --test examples/docs/how-to/deploy/hd/browser.live.test.ts`. CI does not run it. Recorded on Gemini 3.5 Flash: the page showed the `get_weather` tool call for Lisbon, then "The weather in Lisbon today is sunny with a temperature of 24 degrees."

</details>

## When not to use

- **A terminal, not a browser** ([Stream tokens](../models/stream-tokens.md)).
- **The caller does not wait for the answer** ([Run background jobs](../workflows/run-background-jobs.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- [Embed an agent in a Node server](../../deploy/embed-in-a-node-server.md) builds the same server with a reply that arrives whole. This page streams it.
- [Streaming](../../components/streaming.md#events) lists every stream event and which providers emit them.

## Steps

<!-- steps -->
### Open an event stream

<!-- include: examples/docs/how-to/deploy/hd/stream-events-to-a-browser.ts#L3-L27 -->
```ts
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  agent,
  agentStep,
  agentWorkflowStreamEventToJson,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  modelStreamEventToJson,
  outputStep,
  runAgent,
  tool
} from "@omega/core";

// Step 1: open an event stream on the response.
export type Send = (event: string, data: unknown) => void;

export function openEventStream(res: ServerResponse): Send {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); // (1)
  return (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); // (2)
  };
}
```

<!-- annotations -->
1. The server-sent events content type. The handler decides when to close the response. Before that, it stays open.
2. One event is an `event:` line, a `data:` line and a blank line. Each `data` here is JSON.

### Run the agent and forward what it does

<!-- include: examples/docs/how-to/deploy/hd/stream-events-to-a-browser.ts#L29-L58 -->
```ts
// Step 2: run the agent and forward what it does.
const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export const weatherHelper = agent({
  name: "Weather helper",
  instructions: "Call get_weather, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [getWeather]
});

export async function streamAnswer(message: string, send: Send, signal: AbortSignal) {
  const result = await runAgent(weatherHelper, message, {
    run: {
      signal, // (1)
      onModelStreamEvent: (event) => {
        if (event.kind === "model.stream.delta" && typeof event.content === "string") {
          send("delta", event.content); // (2)
        } else if (event.kind === "model.stream.tool_call") {
          send("tool", modelStreamEventToJson(event).toolCall); // (3)
        }
      }
    }
  });
  send("done", { content: result.content, usage: result.usage }); // (4)
}
```

<!-- annotations -->
1. The run stops when this signal aborts, and the model request in flight with it.
2. Text arrives live without an output-stage check or active final-answer verifier. Otherwise, only checked terminal text arrives ([publication rules](../../components/streaming.md#publication-after-checks)). `done` uses the returned answer; reject refuted or unverified results before publishing it.
3. `modelStreamEventToJson` summarises an event as JSON. For a tool call it keeps the id, the name and the argument keys, but omits the argument values.
4. The whole answer and the run's token usage, once the run ends.

### Serve it

<!-- include: examples/docs/how-to/deploy/hd/stream-events-to-a-browser.ts#L60-L105 -->
```ts
// Step 3: serve it.
async function readMessage(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes <= 16 * 1024) chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { message?: unknown };
    const message = body?.message;
    const ok = bytes <= 16 * 1024 && typeof message === "string" && message.trim() !== "";
    return ok ? (message as string) : undefined;
  } catch {
    return undefined;
  }
}

export const PAGE_ORIGINS = ["http://127.0.0.1:3000", "http://localhost:3000"]; // where your page is served from

export function createStreamingServer(): Server {
  return createServer(async (req, res) => {
    const { origin } = req.headers;
    if (origin !== undefined && !PAGE_ORIGINS.includes(origin)) return void res.writeHead(403).end(); // (1)
    if (req.method !== "POST" || req.url !== "/chat") return void res.writeHead(404).end();
    const message = await readMessage(req);
    if (message === undefined) return void res.writeHead(400).end(); // (2)
    const send = openEventStream(res);
    const caller = new AbortController();
    res.on("close", () => caller.abort()); // (3)
    try {
      await streamAnswer(message, send, caller.signal);
    } catch (error) {
      console.error(error);
      if (!caller.signal.aborted) send("error", { message: "The agent could not answer." }); // (4)
    }
    res.end();
  });
}

export async function main(port = 3000) {
  const server = createStreamingServer();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`POST http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`);
  return server;
}
```

<!-- annotations -->
1. Browsers send the calling page's `Origin`, so another site cannot start a run.
2. A bad request is refused with 400 before the stream opens: once the 200 is sent, the status cannot change.
3. When the page closes the connection, the run is aborted.
4. After the stream has opened, an error can only arrive as an event. The page gets a fixed message; the cause stays in the server's log.

### Read the stream in the page

<!-- include: examples/docs/how-to/deploy/hd/stream-events-to-a-browser.ts#L107-L133 -->
```ts
// Step 4: read the stream in the browser. This runs in a browser and in Node alike.
export async function* readEvents(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end); // (1)
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (data !== undefined) yield { event, data: JSON.parse(data) as unknown };
    }
  }
}

export async function ask(url: string, message: string, onEvent: Send) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" }, // (2)
    body: JSON.stringify({ message })
  });
  if (!response.ok) throw new Error(`The server answered ${response.status}.`);
  for await (const { event, data } of readEvents(response)) onEvent(event, data); // (3)
}
```

<!-- annotations -->
1. Events are separated by a blank line, and one network chunk can hold part of an event or several.
2. A `fetch` request can send a JSON body and an `Authorization` header, which [Protect an agent endpoint](protect-an-agent-endpoint.md) needs.
3. In the page, `onEvent` appends each `delta` to the answer, shows each `tool`, and ends on `done` or `error`.
<!-- /steps -->

<details><summary>Source</summary>

Live provider events: `packages/core/src/runtime.ts:9702-9734`. Hold selection and terminal publication: `packages/core/src/runtime.ts:5648-5651`, `packages/core/src/runtime.ts:9819-9821`. Request cancellation: `packages/core/src/runtime.ts:1442`, `packages/core/src/runtime.ts:2771-2772`. Stream summaries retain argument keys and content summaries (`packages/core/src/streaming.ts:394-445`, `packages/core/src/streaming.ts:488-501`). See [Publication after checks](../../components/streaming.md#publication-after-checks).

</details>

## Check that it works

The check starts the server on a free port and asks one question with the reader from the last step, on recorded OpenAI responses:

<!-- verified-by: examples/docs/how-to/deploy/hd/stream-events-to-a-browser.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/stream-events-to-a-browser-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/stream-events-to-a-browser-check.ts -->
```text
tool  {"id":"call_1","name":"get_weather","argumentKeys":["city"]}
delta "In Lisbon today it is"
delta " sunny and 24 degrees."
done  {"content":"In Lisbon today it is sunny and 24 degrees.","usage":{"inputTokens":100,"outputTokens":20,"totalTokens":120}}
```

The `tool` event comes from the first model call; the second call streams the answer as two `delta` events, and `done` repeats it whole with the usage.

## Variations

<!-- tabs -->
<!-- tab: Stream a workflow -->
A workflow run reports steps, not text. Pass `onEvent` to `app.runWorkflow`, and send each event as JSON:

<!-- include: examples/docs/how-to/deploy/hd/stream-events-to-a-browser.ts#L135-L162 -->
```ts
// Variation: stream a workflow run instead of one agent.
const writer = {
  id: "writer",
  name: "Writer",
  instructions: "Reply to the customer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: []
};

export const orderReply = defineWorkflow({
  name: "Order status reply",
  steps: [
    inputStep(),
    agentStep("reply", writer, { input: "Order {{input.orderId}} is delayed to 4 October." }),
    outputStep("final", { inputFrom: "nodes.reply.content" })
  ]
});

export async function streamWorkflow(orderId: string, send: Send) {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(orderReply, { orderId }, {
    onEvent: (event) => {
      if (event.kind === "workflow.model.stream") return; // (1)
      send(event.kind, agentWorkflowStreamEventToJson(event)); // (2)
    }
  });
  send("done", { status: run.status, output: run.output });
}
```

<!-- annotations -->
1. Each model chunk of an agent step arrives as a `workflow.model.stream` event, which holds a summary (kind and text length), not the text. Skip them unless the page draws progress.
2. `agentWorkflowStreamEventToJson` turns an event into JSON: its kind, the run and node ids, and the step's result or the checkpoint.

The page receives `workflow.started` first and `workflow.finished` last, then your `done`, with each round's step events in between.
<!-- /tabs -->

<details><summary>Source</summary>

`onEvent` is awaited: `packages/core/src/framework.ts:769-773`. Agent steps emit their model events as `workflow.model.stream` with a summary: `packages/core/src/workflow.ts:2610-2644`. `agentWorkflowStreamEventToJson`: `packages/core/src/workflow.ts:3391-3428`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A provider without streaming, such as `echo`, sends its whole answer as one `delta` after the call returns, so the page shows it at once.
> - The handler sends each tool call whole, after the model's stream ends; the `model.stream.tool_call_delta` pieces some providers send are not forwarded.
> - Tool results are not stream events. To show them, send them from the tool's `execute`, or read `result.toolResults` when the run ends.

<details><summary>Source</summary>

The providers emit each tool call after the vendor's stream ends: `packages/core/src/models.ts:1468-1498`, `packages/core/src/models.ts:2966-3003`, `packages/core/src/models.ts:4864-4879`. The model stream event kinds, none of which carries a tool result: `packages/core/src/types.ts:735-759`. `modelStreamEventToJson` keeps a delta's length only: `packages/core/src/streaming.ts:412-422`.

</details>

## If something goes wrong

- **The page receives everything at once, at the end.** The model's provider does not stream (see Limits), or a proxy between the page and the server holds the response back; check that it passes this route through unbuffered.
- **`The server answered 403.`** The page's address is not in `PAGE_ORIGINS`: add it.
- **`The server answered 400.`** The request body is not JSON with a non-empty `message` string, or is over 16 KiB.
- **An `error` event with `The agent could not answer.`** The model call failed and the cause is in the server's log: see [Model provider errors](../../help/troubleshooting/model-provider-errors.md).

## Related

<!-- cards -->
- [Streaming](../../components/streaming.md): every stream event, and each provider's support.
- [Approve tool calls from a web UI](approve-tool-calls-from-a-web-ui.md): the same stream, paused for a person's decision.
- [Protect an agent endpoint](protect-an-agent-endpoint.md): check a bearer token before the stream opens.
- [Workflows](../../orchestration/workflows.md): the steps a workflow stream reports.
- [Build a web chat app](../../tutorials/web-chat-app.md): next, a whole chat app on this stream.
<!-- /cards -->
