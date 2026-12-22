# Verify signed webhooks
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/verify-signed-webhooks.ts applies-to=sdk -->

Accept a webhook call only when it carries a fresh HMAC-SHA256 signature of its exact body, made with a secret you share with the sender.

## When to use

- **Another system triggers your agent** by webhook ([steps](#steps)).
- **Only callers who hold the shared secret** may trigger it ([Register the platform with its secret](#register-the-platform-with-its-secret)).
- **You write the sending side** ([Sign each request on the sender's side](#sign-each-request-on-the-senders-side)).

## When not to use

- **Callers are your services with tokens** ([Protect an agent endpoint](protect-an-agent-endpoint.md)).
- **Slack or WhatsApp,** which have their own signatures ([Put an agent in Slack or WhatsApp](put-an-agent-in-slack-or-whatsapp.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- A secret you share with the sender, and a sender that can compute HMAC-SHA256.
- [Signed webhooks](../../integrations/channels/signed-webhooks.md) documents every option of the webhook registry, and [Messaging gateway](../../integrations/channels/gateway.md) the runner behind it. One of each.

## Steps

<!-- steps -->
### Write the brain

The gateway holds no model. It calls your brain's `runTurn` once for each accepted message, with the sender and a session key, and sends back the string you return.

<!-- include: examples/docs/how-to/deploy/hd/verify-signed-webhooks.ts#L3-L33 -->
```ts
import { createServer, type Server } from "node:http";
import { agent, runAgent } from "@omega/core";
import {
  ECHO_PLATFORM,
  GATEWAY_SIGNATURE_HEADER,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  decodeEchoBody,
  signHmacHeader,
  signTimestampedRequest,
  verifyHmacSignature,
  verifyTimestampedSignature,
  type GatewayBrain,
  type GatewayWebhookRegistry,
  type HeaderAccessor
} from "@omega/gateway";

// Step 1: the brain runs one agent turn for each accepted message.
const orderDesk = agent({
  name: "Order desk",
  instructions: "Acknowledge the customer's message in one sentence.",
  model: "openai:gpt-4o-mini"
});

export const brain: GatewayBrain = {
  async runTurn({ sessionKey, source, text }) {
    const run = { sessionId: sessionKey, userId: source.userId };
    const result = await runAgent(orderDesk, text, { run });
    return String(result.content);
  }
};
```

### Register the platform with its secret

<!-- include: examples/docs/how-to/deploy/hd/verify-signed-webhooks.ts#L35-L44 -->
```ts
// Step 2: register the platform with its secret. Only listed senders reach the brain.
export function createWebhook(secret: string, allowedUsers: ReadonlySet<string>) {
  const runner = createGatewayRunner({
    brain,
    authorize: (source) => allowedUsers.has(source.userId) // (1)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({ platform: ECHO_PLATFORM, secret, decode: decodeEchoBody }); // (2)
  return registry;
}
```

<!-- annotations -->
1. The runner denies every sender unless `authorize` returns `true`.
2. `echo` is the generic platform: a JSON body `{ chatId, userId?, text, messageId? }`. The signature covers `<timestamp>.<body>`; a timestamp more than 300 seconds from the registry's clock is refused. With a missing or empty secret, every request gets 503.

### Hand the registry the raw body

<!-- include: examples/docs/how-to/deploy/hd/verify-signed-webhooks.ts#L46-L76 -->
```ts
// Step 3: hand the registry the raw body, byte for byte.
const MAX_BODY_BYTES = 64 * 1024;

export function createWebhookServer(registry: GatewayWebhookRegistry): Server {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/webhooks/orders") {
      return void res.writeHead(404).end();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    }
    if (size > MAX_BODY_BYTES) return void res.writeHead(413).end();
    const rawBody = Buffer.concat(chunks).toString("utf8"); // (1)
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    const result = await registry
      .handle({ platform: ECHO_PLATFORM, rawBody, header })
      .catch(() => ({ status: 500, body: { ok: false } })); // (2)
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
}

export async function main(env = process.env) {
  const secret = env.ORDERS_WEBHOOK_SECRET ?? ""; // (3)
  const server = createWebhookServer(createWebhook(secret, new Set(["cust-1"])));
  await new Promise<void>((resolve) => server.listen(Number(env.PORT ?? 8080), resolve));
  return server;
}
```

<!-- annotations -->
1. The signature covers these bytes. A body that is parsed and serialised again can differ by a space or a key order, and then fails with 401.
2. A refusal is a status, not an exception. Only a callback you supply, such as `authorize`, can reject `handle`; answer 500 then.
3. Load the secret from the environment or a secret store, not from source.

### Sign each request on the sender's side

<!-- include: examples/docs/how-to/deploy/hd/verify-signed-webhooks.ts#L78-L90 -->
```ts
// Step 4: the sender signs a timestamp together with the exact bytes it sends.
export async function sendSigned(url: string, secret: string, message: object) {
  const rawBody = JSON.stringify(message);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...signTimestampedRequest(secret, rawBody) // (1)
    },
    body: rawBody
  });
  return { status: response.status, body: (await response.json()) as unknown };
}
```

<!-- annotations -->
1. `signTimestampedRequest` returns two headers: `x-omega-gateway-timestamp` (Unix seconds) and `x-omega-gateway-signature` (`sha256=` and the hex HMAC-SHA256 of `<timestamp>.<body>`).
<!-- /steps -->

<details><summary>Source</summary>

The brain is called once per accepted message, and a brain that throws becomes a fixed error reply: `packages/gateway/src/runner.ts:137-164`. Without `authorize` every sender is denied: `packages/gateway/src/runner.ts:115`. The registry's checks and answers: `packages/gateway/src/webhook-registry.ts:274-329`; the callbacks that reject `handle`: `packages/gateway/src/webhook-registry.ts:14-16`. The signature helpers: `packages/gateway/src/signature.ts:46-76`. The `echo` body: `packages/gateway/src/adapters/echo.ts:33-53`.

</details>

## Check that it works

The check starts the endpoint on a free port and sends one signed request, then five it must refuse or ignore, on a recorded OpenAI answer:

<!-- verified-by: examples/docs/how-to/deploy/hd/verify-signed-webhooks.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/verify-signed-webhooks-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/verify-signed-webhooks-check.ts -->
```text
signed    200 {"ok":true,"status":"ok","sessionKey":"echo:dm:cust-1","reply":"Thanks: order 1042 is logged as damaged, and a person will reply today."}
replayed  200 {"ok":true,"status":"duplicate","sessionKey":"echo:dm:cust-1"}
unsigned  401 {"ok":false,"reason":"invalid_signature"}
tampered  401 {"ok":false,"reason":"invalid_signature"}
wrong key 401 {"ok":false,"reason":"invalid_signature"}
stranger  200 {"ok":false,"status":"denied","sessionKey":"echo:dm:c-9"}
```

Only the first request reaches the model. A repeated message id is a `duplicate`; no signature, a changed body or another secret get 401; an unknown sender gets `denied`.

## Variations

<!-- tabs -->
<!-- tab: Rotate the secret -->
Registering a platform again replaces its secret at once. To move senders without refusing any, accept both secrets for a while with your `verify`:

<!-- include: examples/docs/how-to/deploy/hd/verify-signed-webhooks.ts#L92-L103 -->
```ts
// Variation: while senders move to a new secret, accept a signature made with either one.
export function registerWithOverlap(registry: GatewayWebhookRegistry, next: string, old: string) {
  const signedWith = (key: string, rawBody: string, header: HeaderAccessor) =>
    verifyTimestampedSignature(key, rawBody, header);
  registry.register({
    platform: ECHO_PLATFORM,
    secret: next,
    decode: decodeEchoBody,
    verify: (_secret, rawBody, header) => // (1)
      signedWith(next, rawBody, header) || signedWith(old, rawBody, header)
  });
}
```

<!-- annotations -->
1. `verify` replaces the default check. The registry passes it the registered secret, which this does not need.

Once every sender signs with the new secret, register the platform with only the new one.
<!-- tab: Use your own timestamp scheme -->
For your own header name, supply a `verify`; it replaces the built-in check, window included:

<!-- include: examples/docs/how-to/deploy/hd/verify-signed-webhooks.ts#L105-L129 -->
```ts
// Variation: your own timestamp header and window, in place of the built-in scheme.
export const TIMESTAMP_HEADER = "x-webhook-timestamp";

export function verifyFresh(secret: string, rawBody: string, header: HeaderAccessor) {
  const stamp = header(TIMESTAMP_HEADER) ?? "";
  if (!(Math.abs(Date.now() / 1000 - Number(stamp)) <= 300)) return false; // (1)
  return verifyHmacSignature(secret, `${stamp}.${rawBody}`, header(GATEWAY_SIGNATURE_HEADER));
}

export function registerFresh(registry: GatewayWebhookRegistry, secret: string) {
  registry.register({
    platform: ECHO_PLATFORM,
    secret,
    decode: decodeEchoBody,
    verify: verifyFresh // (2)
  });
}

export function signFresh(secret: string, rawBody: string, now = Date.now()) {
  const stamp = String(Math.floor(now / 1000));
  return {
    [TIMESTAMP_HEADER]: stamp,
    [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(secret, `${stamp}.${rawBody}`) // (3)
  };
}
```

<!-- annotations -->
1. A missing, malformed or stale timestamp fails before the signature is checked.
2. The registry calls `verifyFresh` in place of the default check.
3. The sender puts the timestamp in `x-webhook-timestamp` and signs `<timestamp>.<body>`.

The test sends a fresh request (200), one ten minutes old (401), one signed over the body alone (401), and one whose body changed after signing (401).
<!-- /tabs -->

<details><summary>Source</summary>

`register` replaces an entry with the same platform: `packages/gateway/src/webhook-registry.ts:261-266`. A custom `verify` receives the registered secret, the raw body and a header reader: `packages/gateway/src/webhook-registry.ts:69`, `packages/gateway/src/webhook-registry.ts:283-290`. The default check signs the body only: `packages/gateway/src/signature.ts:43-44`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The window is 300 seconds each way: keep clocks synced. Inside it a captured request can be sent again; only the runner's in-memory dedupe of 4,096 message ids refuses it, and a body with no string `messageId` is not refused. `replayWindowSec: 0` signs the body alone: for a demo, not in production.
> - The request stays open for the whole turn; a retry gets `duplicate`, with no reply text. (An entry with an adapter answers `202` at once and loses the message if the process dies mid-turn.)
> - The signature proves which system holds the secret, not which person is named in `userId`: whoever signs the body chooses it.
> - TLS and rate limits are not part of the registry. Put them in front of the port.

<details><summary>Source</summary>

The dedupe ring and its size: `packages/gateway/src/runner.ts:20-21`, `packages/gateway/src/runner.ts:179-194`. The registry waits for the turn before it answers: `packages/gateway/src/webhook-registry.ts:249-257`.

</details>

## If something goes wrong

- **Every request gets 401 `invalid_signature`.** The server parsed and re-serialised the body before `handle`, the sender signed other bytes than it sent, the two sides hold different secrets, or the sender's clock is over 300 seconds off.
- **Every request gets 503 `gateway_not_configured`.** `ORDERS_WEBHOOK_SECRET` is empty or unset in the server's environment.
- **A signed request gets 200 with `"status":"denied"`.** The sender's `userId`, or its `chatId` when the body has no `userId`, is not in the allowed set.
- [Channels and the gateway](../../help/troubleshooting/channels-and-gateway.md) lists gateway errors.

## Related

<!-- cards -->
- [Signed webhooks](../../integrations/channels/signed-webhooks.md): every option of the registry, and the `echo` body.
- [Messaging gateway](../../integrations/channels/gateway.md#how-a-message-is-handled): the order of the runner's checks.
- [Cookbook 62](../../../../examples/cookbook/62-signed-webhook-agent/README.md): the same endpoint, driven from a test.
- [Put an agent in Slack or WhatsApp](put-an-agent-in-slack-or-whatsapp.md): platform signatures, and replies sent through the platform's API.
<!-- /cards -->
