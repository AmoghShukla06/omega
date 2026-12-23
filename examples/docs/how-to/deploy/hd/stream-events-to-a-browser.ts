// The code behind "Stream events to a browser": an agent run sent to a browser as server-sent
// events.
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

if (process.argv[1] === import.meta.filename) await main();
