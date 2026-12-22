# Protect an agent endpoint
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/protect-an-agent-endpoint.ts applies-to=sdk -->

Refuse every request to your agent endpoint that has no valid bearer token, and run each accepted request as the caller the token belongs to.

## When to use

- **Your agent is behind an HTTP endpoint** other services call ([steps](#steps)).
- **Each caller must see only their own conversation memory** ([Give the agent conversation memory](#give-the-agent-conversation-memory)).
- **Bad tokens must be refused before any work** ([Check the token before anything else](#check-the-token-before-anything-else)).

## When not to use

- **Another system triggers the agent with a webhook** ([Verify signed webhooks](verify-signed-webhooks.md)).
- **People chat from a messaging app** ([Pair users with a bot](pair-users-with-a-bot.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- [Embed an agent in a Node server](../../deploy/embed-in-a-node-server.md) builds the server this page adds a token check to.
- [Memory in agents](../../memory/in-agents.md#memorypolicy) explains the memory policy, and [Scopes and tenancy](../../memory/scopes-and-tenancy.md#the-fail-closed-recall-gate) how a run's ids decide what it recalls.

## Steps

<!-- steps -->
### Know your callers by the hash of their token

<!-- include: examples/docs/how-to/deploy/hd/protect-an-agent-endpoint.ts#L3-L24 -->
```ts
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { agent, InMemoryMemoryStore, runAgent, type MemoryStore } from "@omega/core";

// Step 1: know your callers by the SHA-256 of their token.
export interface Caller {
  readonly userId: string;
  readonly orgId: string;
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function loadCallers(json = process.env.AGENT_CALLERS ?? "[]") {
  const rows = JSON.parse(json) as (Caller & { tokenSha256: string })[]; // (1)
  return new Map(rows.map(({ tokenSha256, userId, orgId }) => [tokenSha256, { userId, orgId }]));
}

export function callerFor(authorization: string | undefined, callers: ReadonlyMap<string, Caller>) {
  const token = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1];
  return token === undefined ? undefined : callers.get(sha256(token)); // (2)
}
```

<!-- annotations -->
1. `AGENT_CALLERS` holds, for each caller, the SHA-256 of their token and the ids to run as. The caller map contains token hashes and caller ids, not token values.
2. The presented token is hashed and the hash looked up. A missing header, another scheme or an unknown token finds no caller.

### Give the agent conversation memory

<!-- include: examples/docs/how-to/deploy/hd/protect-an-agent-endpoint.ts#L26-L37 -->
```ts
// Step 2: an agent that remembers the conversation.
export const assistant = agent({
  name: "Account assistant",
  instructions: "Answer in one sentence, using what the user told you earlier when it helps.",
  model: "openai:gpt-4o-mini",
  memory: {
    enabled: true,
    scopes: ["session"], // (1)
    writeUserMessages: true,
    writeAssistantMessages: true
  }
});
```

<!-- annotations -->
1. The runtime stores each input and answer as a `session` record that also carries the run's `userId`. Recall admits a `session` record only for a run with the same `sessionId`.

### Check the token before anything else

<!-- include: examples/docs/how-to/deploy/hd/protect-an-agent-endpoint.ts#L39-L86 -->
```ts
// Step 3: check the token first, then run as that caller.
async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes <= 16 * 1024) chunks.push(chunk);
  }
  try {
    if (bytes > 16 * 1024) return null;
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

export function createProtectedServer(callers: ReadonlyMap<string, Caller>, memory: MemoryStore) {
  return createServer(async (req, res) => {
    const send = (status: number, json: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(json));
    };
    if (req.method !== "POST" || req.url !== "/chat") return send(404, { error: "Not found." });
    const caller = callerFor(req.headers.authorization, callers);
    if (caller === undefined) {
      req.resume(); // (1)
      const challenge = { "www-authenticate": "Bearer" };
      return send(401, { error: "Send Authorization: Bearer <token>." }, challenge);
    }
    const body = (await readBody(req)) as { message?: unknown; conversation?: unknown } | null;
    if (typeof body?.message !== "string") return send(400, { error: 'Send {"message": "..."}.' });
    const conversation = typeof body.conversation === "string" ? body.conversation : "default";
    try {
      const result = await runAgent(assistant, body.message, {
        memory,
        run: {
          userId: caller.userId, // (2)
          orgId: caller.orgId,
          sessionId: `${caller.userId}/${conversation}` // (3)
        }
      });
      send(200, { reply: result.content });
    } catch (error) {
      console.error(error);
      send(502, { error: "The agent could not answer." });
    }
  });
}
```

<!-- annotations -->
1. The refusal comes before the body is read and before any model call.
2. The run's `userId` and `orgId` come from the token, not from the body. A body that names another `userId` changes nothing.
3. The session id starts with the caller's id, so two callers who pick the same conversation name do not share a session.

### Start the server

<!-- include: examples/docs/how-to/deploy/hd/protect-an-agent-endpoint.ts#L88-L93 -->
```ts
export async function main(port = 3000) {
  const server = createProtectedServer(loadCallers(), new InMemoryMemoryStore()); // (1)
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`POST http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`);
  return server;
}
```

<!-- annotations -->
1. One store serves every caller; the ids on each record keep them apart. The in-memory store is empty after a restart. For memory that lasts, pass a file or SQLite store from [Memory stores](../../memory/stores.md).
<!-- /steps -->

<details><summary>Source</summary>

The automatic `session` writes carry the run's `userId` as `ownerId`: `packages/core/src/runtime.ts:9719-9733`, `packages/core/src/runtime.ts:9754-9769`. Recall searches with the run's `userId`, `orgId` and `sessionId`: `packages/core/src/contexts.ts:243-255`. A `session` record needs the same `sessionId` and matching `ownerId` values, including when both owners are absent: `packages/memory/src/stores/memory.ts:13239-13249`.

</details>

## Check that it works

The check starts the server with two callers, Ada and Bob, and sends five requests. The model's three answers are recorded OpenAI responses, so no key and no network are needed. Each answered line ends with the number of memory records recalled into the model's prompt:

<!-- verified-by: examples/docs/how-to/deploy/hd/protect-an-agent-endpoint.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/protect-an-agent-endpoint-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/protect-an-agent-endpoint-check.ts -->
```text
no token    401 {"error":"Send Authorization: Bearer <token>."}
wrong token 401 {"error":"Send Authorization: Bearer <token>."}
ada tells   200 {"reply":"Noted: your locker code is 4417."}  (memories recalled: 0)
ada asks    200 {"reply":"Your locker code is 4417."}  (memories recalled: 2)
bob asks    200 {"reply":"I do not know your locker code."}  (memories recalled: 0)
```

The two refused requests get 401 with a `www-authenticate: Bearer` header, and make no model call. Ada's second request recalls the two records her first one stored. Bob sends the same conversation name and claims `"userId": "ada"` in the body, and recalls nothing of Ada's.

## Limits

> [!WARNING]
> **Limits.**
> - To invalidate a token, remove its hash from `AGENT_CALLERS` and restart the server; otherwise it stays valid. Expiry, rotation and rate limits are yours to add, and so is TLS in front of the port.
> - The runtime's automatic memory records carry the run's `orgId` only when the run passes one; pass it, or remove an organisation's memory by selecting its records by `ownerId`. See [Memory in agents](../../memory/in-agents.md).
> - A store's `list()` and `delete()` check the tenant only when the call passes an `identity`; search does so on every call. Pass the caller's identity on every call you expose. [Details](../../help/known-issues.md#list-and-delete-act-for-every-tenant-unless-you-pass-an-identity)

## If something goes wrong

- **Every request gets 401.** The header is not `Authorization: Bearer <token>`, or the hash in `AGENT_CALLERS` was computed over other text, such as the token with a trailing newline.
- **A caller's earlier messages are not recalled.** The `conversation` differs between the requests, or the server restarted with the in-memory store.
- **502 `The agent could not answer.`** The model call failed and the cause is in the server's log: see [Model provider errors](../../help/troubleshooting/model-provider-errors.md).

## Related

<!-- cards -->
- [Embed an agent in a Node server](../../deploy/embed-in-a-node-server.md): the same server without the token check.
- [Scopes and tenancy](../../memory/scopes-and-tenancy.md#tenant-ids-on-every-record): which run id each memory scope needs.
- [Stream events to a browser](stream-events-to-a-browser.md): a streaming endpoint whose browser reader can send the `Authorization` header.
- [Approve tool calls from a web UI](approve-tool-calls-from-a-web-ui.md): a decision route that should run behind this check.
<!-- /cards -->
