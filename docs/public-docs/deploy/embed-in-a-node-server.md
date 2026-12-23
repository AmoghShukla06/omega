# Embed an agent in a Node server
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/embed-in-a-node-server/http-server.test.ts applies-to=sdk -->

Choose `omega serve` for a Studio project, or your own Node routes around core `runAgent`. For `createOmegaAgent`, use the [Omega Agents HTTP example](../components/omega-agents-operations.md#serve-over-http); `omega dev` runs it through an [`omegaAgentEntry`](../components/omega-agents-operations.md#studio-and-observation).

## When to use

- **Another service asks an agent questions over HTTP.** One POST route runs the agent ([Handle the request](#handle-the-request)).
- **A web page talks to your agent through your backend.** The vendor key stays on the server ([Start the server](#start-the-server)).
- **You already run Express, Hono or Fastify.** Reuse `answer()`, which knows nothing about HTTP ([Answer one request body](#answer-one-request-body)).

<details><summary>Source</summary>

The keyless test replays a recorded OpenAI reply through a real `node:http` server. `examples/docs/deploy/embed-in-a-node-server/http-server.live.test.ts` sends the same request to OpenAI: `OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... node --import tsx --test examples/docs/deploy/embed-in-a-node-server/http-server.live.test.ts`. It has not been run: no OpenAI key was available.

</details>

## When not to use

- **People chat from a browser on your own machine.** Use the built-in console ([Chat in the local web GUI](web-gui.md)).
- **Runs take minutes or need recorded progress.** Queue them and drain them with a worker ([Host Omega yourself](self-hosting.md#queue-runs-and-drain-them-with-a-worker)).
- **The browser should see tokens as they arrive.** Stream the run ([Stream events to a browser](../how-to/deploy/stream-events-to-a-browser.md)).

## Before you start

- A built checkout ([Installation](../get-started/installation.md)).
- Familiarity with [Agents](../components/agents.md); this guide calls `runAgent` per request.
- An API key (such as `OPENAI_API_KEY`) for live models; the check below runs keyless.

## Serve a Studio agent project

`omega serve` provides authenticated `/studio/v1`, SQLite storage and shutdown draining (its `packages/agent-server` implementation ships inside the CLI).

This keyless project exports `agent()` and `app` (required for Studio execution). Keep the module and manifest together.

<!-- include: examples/docs/deploy/serve-agent/project.ts -->
```ts
import { agent, createOmega, InMemoryTraceSink } from "@omega/core";

export const helper = agent({
  id: "helper",
  name: "Helper",
  instructions: "Answer the user's question.",
  model: "echo"
});
// Studio needs the app export to execute an agent entry, not just display it.
export const app = createOmega({ agents: [helper], trace: new InMemoryTraceSink() });
```

The `omega.studio.json` manifest selects the export:

<!-- include: examples/docs/deploy/serve-agent/omega.studio.json -->
```json
{
  "name": "http-agent-example",
  "entries": [
    { "id": "helper", "kind": "agent", "module": "./project.ts", "export": "helper" }
  ]
}
```

From the built repository root, generate a token file and start. Do not pass token values in arguments. Ctrl-C stops it; the Studio page is on; `--no-studio` leaves it out.

<!-- verified-by: examples/docs/deploy/serve-agent/serve.test.ts -->
```bash
mkdir -p .omega/docs-serve
node packages/cli/dist/index.js serve --project examples/docs/deploy/serve-agent --host 127.0.0.1 --port 8080 --store .omega/docs-serve/runs.sqlite --token-file .omega/docs-serve/token --create-token-file
```

In another terminal, authenticate, send a message and read its transcript:

<!-- include: examples/docs/deploy/serve-agent/client.ts -->
```ts
import { readFile } from "node:fs/promises";
import { StudioClient } from "@omega/studio-protocol";

export async function main(baseUrl: string, tokenFile: string) {
  const token = (await readFile(tokenFile, "utf8")).trim();
  const client = new StudioClient({ baseUrl, token });
  const thread = await client.createThread({ entryId: "helper" });
  const result = await client.sendChatMessage(thread.id, { message: "Hello" });
  const chat = await client.chat(thread.id);
  return { status: result.status, transcript: chat.transcript };
}

if (process.argv[1] === import.meta.filename) {
  console.log(await main(process.argv[2] ?? "http://127.0.0.1:8080", process.argv[3] ?? ".omega/docs-serve/token"));
}
```

<!-- verified-by: examples/docs/deploy/serve-agent/serve.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/serve-agent/client.ts
```

CI tests the actual CLI, an unauthenticated refusal and this client's echo reply—not a live provider. The server contract lists token exceptions and origin checks; project data needs authentication. Before external binding, add TLS and user/tenant authorization. See the [server contract](../../../packages/agent-server/README.md).

## Steps

Below: a **custom Node server**, without `omega serve`'s authentication or store.

<!-- steps -->
### Define the agent

Define the agent once; vendor calls start only when requests run it.

<!-- include: examples/docs/deploy/embed-in-a-node-server/http-server.ts#L3-L12 -->
```ts
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { agent, runAgent } from "@omega/sdk";

// Step 1: define the agent once, when the server starts.
export const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy in one or two sentences.",
  model: "openai:gpt-4o-mini"
});
```

### Answer one request body

`answer` accepts a parsed body and abort signal, returning status and JSON independently of the HTTP framework.

<!-- include: examples/docs/deploy/embed-in-a-node-server/http-server.ts#L14-L22 -->
```ts
// Step 2: answer one request body. It knows nothing about HTTP.
export async function answer(body: unknown, signal: AbortSignal) {
  const message = (body as { message?: unknown } | null)?.message;
  if (typeof message !== "string" || message.trim() === "") {
    return { status: 400, json: { error: 'Send a JSON body such as {"message": "..."}.' } };
  }
  const result = await runAgent(support, message, { run: { signal } }); // (1)
  return { status: 200, json: { reply: result.content, usage: result.usage } };
}
```

<!-- annotations -->
1. `runAgent` builds the vendor's provider for this run and reads the key from the vendor's variable. `run.signal` aborts the run: an aborted signal rejects it before any model call.

### Read the body with a limit

Buffer at most 16 KiB: larger bodies get `413`; invalid JSON gets `400`.

<!-- include: examples/docs/deploy/embed-in-a-node-server/http-server.ts#L24-L40 -->
```ts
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
```

<!-- annotations -->
1. The loop keeps reading past the limit without storing, so the client still receives the `413` instead of a reset connection.

### Handle the request

Only `POST /chat` reaches the agent. Everything else answers `404` without a model call.

<!-- include: examples/docs/deploy/embed-in-a-node-server/http-server.ts#L42-L62 -->
```ts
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
```

<!-- annotations -->
1. Browsers add `Origin` to a POST, so no website can run your agent. For your own page, compare it with that page's origin.
2. When the caller disconnects, the response closes and the run is aborted, which also aborts the model request.
3. A failed run (a rejected key, a vendor outage) is logged on the server. The caller gets a fixed `502` message, not the provider's error text.

### Start the server

<!-- include: examples/docs/deploy/embed-in-a-node-server/http-server.ts#L64-L70 -->
```ts
export async function main(port = 3000) {
  const server = createAgentServer();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve)); // (1)
  const { port: bound } = server.address() as AddressInfo;
  console.log(`POST http://127.0.0.1:${bound}/chat`);
  return server;
}
```

<!-- annotations -->
1. `127.0.0.1` accepts connections from this machine only. Bind another address only behind your own authentication: see [Protect an agent endpoint](../how-to/deploy/protect-an-agent-endpoint.md).
<!-- /steps -->

## Check that it works

This script starts the server on a free local port and sends it three real HTTP requests. The model's answer is a recorded OpenAI response, so it needs no key and no network:

<!-- verified-by: examples/docs/deploy/embed-in-a-node-server/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/embed-in-a-node-server/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/embed-in-a-node-server/check.ts -->
```text
200 {"reply":"Yes. Gifts can be returned within 30 days with the gift receipt.","usage":{"inputTokens":50,"outputTokens":10,"totalTokens":60}}
400 {"error":"Send a JSON body such as {\"message\": \"...\"}."}
400 {"error":"The body is not JSON."}
```

Only the valid request reaches the model and returns usage; missing `message` and invalid JSON are rejected first.

To serve a real model, set the vendor's key and run the file itself, then call it from a second terminal:

> [!CAUTION]
> The `curl` call runs the agent on OpenAI with your key, and OpenAI bills your account for it.

```text title="Not run by CI: calls OpenAI"
export OPENAI_API_KEY="<your OpenAI API key>"
node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs examples/docs/deploy/embed-in-a-node-server/http-server.ts
curl -s http://127.0.0.1:3000/chat -d '{"message": "Can I return a gift?"}'
```

### What each request gets

The test beside the example sends each of these and checks the status, the body and whether the model was called:

| Request | Status | Body | Model called |
| --- | --- | --- | --- |
| `POST /chat` with `{"message": "..."}` | `200` | `{"reply", "usage"}` | yes |
| `POST /chat` with no `message`, or an empty one | `400` | `{"error"}` | no |
| `POST /chat` with a body that is not JSON | `400` | `{"error"}` | no |
| `POST /chat` with a body over 16 KiB | `413` | `{"error"}` | no |
| Any other method or path | `404` | `{"error"}` | no |
| The model call fails | `502` | a fixed `{"error"}` | yes; the error is logged on the server |
| The caller disconnects during the run | none | none | the model request is aborted |

<details><summary>Source</summary>

With no `providers`, `runAgent` builds the provider from the model string for each call (`packages/core/src/framework.ts:2991-2995`), and provider construction selects the explicit key or the vendor's environment variable (`packages/core/src/models.ts:7251-7252`). An already-aborted `signal` rejects before any model call. The runtime throws the signal's reason when it is an `Error`; otherwise it throws `Error("Runtime run aborted.")` (`packages/core/src/types.ts:1538-1542`, `packages/core/src/runtime.ts:11611-11619`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The server has no authentication. Anyone who can reach its port can run the agent at your expense. See [Some open-source servers listen over plain HTTP](../help/known-issues.md#some-open-source-servers-listen-over-plain-http).
> - Each request is a new run with no memory of earlier requests. To carry a conversation, send the history with the run: see [Continue a conversation](../how-to/agents/continue-a-conversation.md).
> - The reply arrives whole, when the run ends. To send tokens as they arrive, see [Stream events to a browser](../how-to/deploy/stream-events-to-a-browser.md).

## If something goes wrong

- [Model provider errors](../help/troubleshooting/model-provider-errors.md): the server answers `502` and logs `Model provider <id> failed: <status>`.
- [Running agents](../help/troubleshooting/running-agents.md): a run fails before it reaches the model.

## Related

<!-- cards -->
- [Agents](../components/agents.md): every option of an agent, and `runAgent`.
- [Protect an agent endpoint](../how-to/deploy/protect-an-agent-endpoint.md): check a bearer token before the run.
- [Cancel a run](../how-to/agents/cancel-a-run.md): abort signals in more detail.
- [Stream events to a browser](../how-to/deploy/stream-events-to-a-browser.md): the same server, streaming.
<!-- /cards -->
