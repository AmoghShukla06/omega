// The code behind "Embed an agent in a Node server": an agent behind a `node:http` server. Each
// `### Step` on the page includes one contiguous line range of this file, in page order.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { agent, runAgent } from "@omega/sdk";

// Step 1: define the agent once, when the server starts.
export const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy in one or two sentences.",
  model: "openai:gpt-4o-mini"
});

// Step 2: answer one request body. It knows nothing about HTTP.
export async function answer(body: unknown, signal: AbortSignal) {
  const message = (body as { message?: unknown } | null)?.message;
  if (typeof message !== "string" || message.trim() === "") {
    return { status: 400, json: { error: 'Send a JSON body such as {"message": "..."}.' } };
  }
  const result = await runAgent(support, message, { run: { signal } }); // (1)
  return { status: 200, json: { reply: result.content, usage: result.usage } };
}

// Step 3: read the request body, with a size limit.
const MAX_BODY_BYTES = 16 * 1024;

export async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes <= MAX_BODY_BYTES) chunks.push(chunk); // (1)
  }
  if (bytes > MAX_BODY_BYTES) return { status: 413, json: { error: "Body over 16 KiB." } };
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    return { status: 400, json: { error: "The body is not JSON." } };
  }
}

// Step 4: the HTTP handler and the server.
export function createAgentServer(): Server {
  return createServer(async (req, res) => {
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
    };
    if (req.method !== "POST" || req.url !== "/chat") return send(404, { error: "Not found." });
    if (req.headers.origin !== undefined) return send(403, { error: "Not for web pages." }); // (1)
    const read = await readJson(req);
    if (!("body" in read)) return send(read.status, read.json);
    const caller = new AbortController();
    res.on("close", () => caller.abort()); // (2)
    try {
      const reply = await answer(read.body, caller.signal);
      send(reply.status, reply.json);
    } catch (error) {
      console.error(error); // (3)
      if (!res.headersSent) send(502, { error: "The agent could not answer." });
    }
  });
}

export async function main(port = 3000) {
  const server = createAgentServer();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve)); // (1)
  const { port: bound } = server.address() as AddressInfo;
  console.log(`POST http://127.0.0.1:${bound}/chat`);
  return server;
}

if (process.argv[1] === import.meta.filename) await main();
