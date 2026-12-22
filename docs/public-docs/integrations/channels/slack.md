# Slack
<!-- page: type=integration status=ready evidence=ci-replay vendor=slack package=@omega/gateway import=@omega/gateway applies-to=sdk live=experimental-unverified live-checked=2026-12-14 -->

Put an agent in Slack through the Events API. Slack posts each message to your endpoint signed with your app's signing secret; the gateway checks the signature, answers Slack's URL check, runs the agent and posts the reply with your bot token.


## When to use

- **A bot your team messages in Slack**, in DMs or channels: the [minimal example](#minimal-example).
- **Answers in the thread the question came from**: [what reaches the agent](#what-reaches-the-agent).
- **Slow answers that must not make Slack resend the event**: [acknowledge first](#acknowledge-first-then-answer), which is the default.
- **Slack and other chat apps on one server**: [cookbook 63](../../../../examples/cookbook/63-slack-and-whatsapp-handlers/README.md).

## When not to use

- **Slash commands, buttons, modals or app mentions.** Only plain messages are decoded; use Slack's [Bolt](https://docs.slack.dev/tools/bolt-js/) and call your agent from its handler.
- **No public HTTPS URL.** There is no Socket Mode; [Telegram's long polling](telegram.md#without-a-public-url-long-polling) needs none.
- **A chat box in your own web app.** Stream events to the browser: the [web chat tutorial](../../tutorials/web-chat-app.md).

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Slack's `v0` request signature | yes | `verifySlackSignature`, with a 300-second window on the timestamp |
| The Events API URL check | yes | `slackUrlVerificationIntercept` echoes the `challenge` |
| Direct messages, channels and group chats | yes | `channel_type` `im` is a DM; each member of a channel has their own session |
| Stream the answer by editing it | yes | `chat.update`, when the brain calls `onProgress` |
| Ignore the bot's own posts, edits and joins | yes | Anything with `bot_id` or a `subtype` is ignored |
| Reply inside the user's thread | yes | A reply to a threaded message is posted with its `thread_ts`; a top-level message is answered in the channel |
| Typing indicator | no | The adapter has none |
| Long answers | yes | Split into messages of at most 3900 characters |

- **Import:** `import { createSlackAdapter, verifySlackSignature } from "@omega/gateway"`.
- **Credentials:** the app's signing secret, and a bot token for posting.
- **Headers:** `x-slack-signature` (`SLACK_SIGNATURE_HEADER`) and `x-slack-request-timestamp` (`SLACK_TIMESTAMP_HEADER`).
- **Behind it:** the [gateway runner](gateway.md) and the [webhook registry](signed-webhooks.md). The library reads no environment variables.
- **Reference:** [`@omega/gateway`](../../reference/packages/gateway.md).

<details><summary>Source</summary>

`packages/gateway/src/adapters/slack.ts:17-296`: the signature check (`packages/gateway/src/adapters/slack.ts:31-46`), the URL check (`packages/gateway/src/adapters/slack.ts:49-59`), the decoder (`packages/gateway/src/adapters/slack.ts:96-125`) and the adapter, which has no `typing` (`packages/gateway/src/adapters/slack.ts:161-296`).

</details>

## Set up

<!-- steps -->
### Create a Slack app

Create an app for your workspace in Slack's app settings. Copy its signing secret.

### Give it a bot token

Add the `chat:write` bot scope (and `files:write` to send files), install the app to the workspace, and copy the bot token (`xoxb-…`).

### Subscribe to message events

Turn on event subscriptions with the request URL `https://<your host>/gateway/slack/webhook`, and subscribe the bot to message events, such as `message.im` for direct messages. Slack sends a signed URL check to that address first; the registration below answers it.
<!-- /steps -->

## Minimal example

The registration: Slack's signature check, its URL check, the decoder, and the adapter that posts replies:

<!-- include: examples/docs/integrations/channels/slack.ts#L3-L29 -->
```ts
import {
  SLACK_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createSlackAdapter,
  decodeSlackEvent,
  slackUrlVerificationIntercept,
  verifySlackSignature
} from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export function createSlackWebhook(signingSecret: string, botToken: string) {
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "U024BE7LH" // (1)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: SLACK_PLATFORM,
    secret: signingSecret, // (2)
    verify: verifySlackSignature,
    intercept: slackUrlVerificationIntercept, // (3)
    decode: decodeSlackEvent, // (4)
    adapter: createSlackAdapter({ botToken }) // (5)
  });
  return registry;
}
```

<!-- annotations -->
1. Only this Slack user may talk to the agent. The brain is the support desk from the [gateway page](gateway.md#minimal-example).
2. The app's signing secret.
3. Answers Slack's `url_verification` request before any message is decoded.
4. Plain user messages only.
5. The outbound side: `chat.postMessage` and `chat.update`, with the bot token.

[Run it as a server](#run-it-as-a-server) puts it behind HTTP. Slack's requests look like this, signed over `v0:<timestamp>:<body>`:

<!-- include: examples/docs/integrations/channels/slack-requests.ts#L3-L35 -->
```ts
import { SLACK_PLATFORM, hmacSha256Hex } from "@omega/gateway";
import { createSlackWebhook } from "./slack.ts";

export async function main(
  signingSecret = "your-app-signing-secret",
  botToken = process.env.SLACK_BOT_TOKEN ?? ""
) {
  const registry = createSlackWebhook(signingSecret, botToken);
  const deliver = async (payload: object) => {
    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${hmacSha256Hex(signingSecret, `v0:${timestamp}:${rawBody}`)}`; // (1)
    const headers: Record<string, string> = {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature
    };
    return registry.handle({ platform: SLACK_PLATFORM, rawBody, header: (name) => headers[name] });
  };
  const message = (extra: object) => ({
    type: "event_callback",
    event: { type: "message", channel: "D0C1", channel_type: "im", user: "U024BE7LH", ...extra }
  });
  const answers = {
    urlCheck: await deliver({ type: "url_verification", challenge: "3eZbrw1aB" }), // (2)
    message: await deliver(message({ text: "Is order 88 shipped?", ts: "1758700001.000100" })),
    botEcho: await deliver(message({ text: "Yes.", bot_id: "B01", ts: "1758700002.000200" })) // (3)
  };
  await registry.settled(); // the 202 came first; wait for the reply to be posted
  for (const [name, answer] of Object.entries(answers)) {
    console.log(`${name.padEnd(8)} ${answer.status} ${JSON.stringify(answer.body)}`);
  }
  return answers;
}
```

<!-- annotations -->
1. Slack's signature: the HMAC-SHA256 of `v0:<timestamp>:<body>` under the signing secret, prefixed `v0=`.
2. The URL check.
3. The bot's own post, which Slack also delivers.

With the agent's model reply recorded and a stand-in for the Slack Web API, which hides the token, the run prints:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/slack-output.ts -->
```text
urlCheck 200 {"challenge":"3eZbrw1aB"}
message  202 {"ok":true,"status":"accepted"}
botEcho  200 {"ok":true,"ignored":true}
Slack API chat.postMessage Bearer <redacted> {"channel":"D0C1","text":"Yes: order 88 left the warehouse this morning."}
```

The URL check is answered directly. The message gets `202 accepted` at once and the reply goes out through `chat.postMessage` in the background. The bot's own post is ignored, so the bot does not answer itself.

> [!NOTE]
> Tested in CI against fixture responses; CI does not call Slack or the model vendor.

## Run it as a server

The same registration behind `node:http`, ready to deploy behind HTTPS at the request URL you gave Slack. Set `SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN`:

<!-- include: examples/docs/integrations/channels/slack-server.ts#L3-L37 -->
```ts
import { once } from "node:events";
import { createServer } from "node:http";
import { SLACK_PLATFORM } from "@omega/gateway";
import { createSlackWebhook } from "./slack.ts";

const MAX_BODY_BYTES = 1_000_000;

export async function main(env = process.env) {
  const registry = createSlackWebhook(
    env.SLACK_SIGNING_SECRET ?? "", // (1)
    env.SLACK_BOT_TOKEN ?? ""
  );
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/gateway/slack/webhook") {
      return void res.writeHead(404).end();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return void res.writeHead(413).end();
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8"); // (2)
    const header = (name: string) => [req.headers[name.toLowerCase()]].flat()[0];
    const result = await registry
      .handle({ platform: SLACK_PLATFORM, rawBody, header }) // (3)
      .catch(() => ({ status: 500, body: { ok: false } }));
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
  server.listen(Number(env.PORT ?? 8080));
  await once(server, "listening");
  return server;
}
```

<!-- annotations -->
1. Without it, the registry answers every request with 503, the URL check included.
2. The bytes Slack signed, joined before they are decoded, so a character split across two chunks survives. Capped at a million bytes.
3. The URL check comes back as `{ "challenge": … }`, and a message as `202 accepted` at once, before the reply is posted.

The test starts it on a loopback port and checks the URL check, a signed message answered through `chat.postMessage`, and 401 for an unsigned one. Another test signs a 210 KB body of three-byte characters, which arrives in several chunks, and checks that it verifies.

<details><summary>Source</summary>

The registry answers every status itself (`packages/gateway/src/webhook-registry.ts:274-330`). With the default `ackFirst`, an exception from `authorize`, `gate`, `resolveAccount` or `sessionKey` happens after the 202: it goes to `onDeliveryError`, or to `console.error` without one, and does not reject `handle`. With `ackFirst: false` it rejects `handle` (`packages/gateway/src/runner.ts:175-222`), which the server answers with 500.

</details>

## Run it as its own process

This run starts `slack-server.ts` as a separate process and talks to it only over HTTP. The Slack Web API and the model are a local stand-in, so no token or network is needed. The request is signed the way Slack documents it, with `node:crypto`:

<!-- include: examples/docs/integrations/channels/server-process.ts#L35-L43 -->
```ts
function delivery(platform: Platform, text: string): { body: string; headers: Record<string, string> } {
  if (platform === "slack") {
    const body = JSON.stringify({
      type: "event_callback",
      event: { type: "message", channel: "D0C1", channel_type: "im", user: "U024BE7LH", text, ts: "1758700001.000100" }
    });
    const ts = String(Math.floor(Date.now() / 1000));
    return { body, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmac(SECRETS.slack, `v0:${ts}:${body}`)}` } }; // (1)
  }
```

<!-- annotations -->
1. `v0=` and the HMAC-SHA256 of `v0:<timestamp>:<body>` under the signing secret.

It posts the message signed, then with the body changed after signing:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/server-process.ts slack -->
```text
signed   -> 202 {"ok":true,"status":"accepted"}
tampered -> 401 {"ok":false,"reason":"invalid_signature"}
model saw: ["Is order 88 shipped?"]
slack API chat.postMessage (Bearer <redacted>) {"channel":"D0C1","text":"Yes: order 88 left the warehouse this morning."}
```

The signed message reached the agent and its reply went to `chat.postMessage` with the bot token. The tampered one got 401 and did not reach the model. [Test a channel bot end to end](end-to-end.md) runs all three platforms this way.

<details><summary>Source</summary>

`examples/docs/integrations/channels/server-process.ts` and its test, which also checks the exact bot token the stand-in received.

Live smoke test against Slack itself: it posts one message and edits it, and is skipped unless both variables are set.

**Status:** Experimental: not yet verified against the live service (status as of 2026-12-14). The smoke test has not been run: no Slack token was available.

<!-- verified-by: packages/gateway/src/adapters/channels.live.test.ts -->
```text title="Not run by CI: needs a Slack token"
SLACK_BOT_TOKEN=xoxb-... SLACK_TEST_CHANNEL_ID=C0... \
  pnpm --filter ./packages/gateway exec vitest run src/adapters/channels.live.test.ts
```

</details>

## Acknowledge first, then answer

Slack's Events API expects a 200 within three seconds and sends the event again when it does not get one. The registry already answers first. For an entry with an `adapter`, `ackFirst` defaults to `true`: once the signature and the decoder pass, it answers `202 { "ok": true, "status": "accepted" }` and runs the turn and the reply in the background.

- **A crash loses the message.** Slack was told 202 and will not resend. A crash, deploy, kill or serverless freeze before the turn ends leaves it unanswered; nothing is queued. If you cannot lose one, set `ackFirst: false` and answer within three seconds, or put a durable queue in front.
- **The answer is not the outcome.** A stranger, a redelivery and a failed post all get 202. Read the runner's `onEvent` (`duplicate`, `denied`, `error`) and the registry's `onDeliveryError`; without one, a failure goes to `console.error` (without the message text).
- **Await `registry.settled()`** before exit. At 256 turns in flight (`maxInFlight`) a delivery gets `503 overloaded`, and Slack retries it.

With `ackFirst: false` the request waits for the reply and the answer carries the outcome (`delivered`, `denied`, `duplicate`, `send_failed`).

<details><summary>Source</summary>

The early answer and the cap are in `packages/gateway/src/webhook-registry.ts:229-232`; the background job reports failures with `reportError` (`packages/gateway/src/webhook-registry.ts:191-201`) and `settled()` waits for it (`packages/gateway/src/webhook-registry.ts:341-345`). A repeated message id is refused by the runner (`packages/gateway/src/runner.ts:179-194`).

</details>

## The signature and its window

`verifySlackSignature(secret, rawBody, header, now?)` accepts a request when both headers are present, the timestamp is within `SLACK_REPLAY_WINDOW_SEC` (300 seconds) of `now` in either direction, and the signature matches. A request captured and sent again after five minutes is refused. The registry calls it with the current time; pass `now`, in milliseconds, to check at another time.

<!-- include: examples/docs/integrations/channels/slack-signature.ts#L2-L29 -->
```ts
import {
  SLACK_REPLAY_WINDOW_SEC,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  hmacSha256Hex,
  verifySlackSignature
} from "@omega/gateway";

export async function main() {
  const secret = "your-app-signing-secret";
  const rawBody = '{"type":"event_callback"}';
  const sentAt = 1_758_700_000; // (1)
  const headers: Record<string, string> = {
    [SLACK_TIMESTAMP_HEADER]: String(sentAt),
    [SLACK_SIGNATURE_HEADER]: `v0=${hmacSha256Hex(secret, `v0:${sentAt}:${rawBody}`)}` // (2)
  };
  const header = (name: string) => headers[name];
  const at = (seconds: number) => // (3)
    verifySlackSignature(secret, rawBody, header, seconds * 1000);
  return {
    window: SLACK_REPLAY_WINDOW_SEC,
    onTime: at(sentAt + 10),
    atTheEdge: at(sentAt + SLACK_REPLAY_WINDOW_SEC),
    tooLate: at(sentAt + SLACK_REPLAY_WINDOW_SEC + 1),
    tooEarly: at(sentAt - SLACK_REPLAY_WINDOW_SEC - 1),
    otherBody: verifySlackSignature(secret, `${rawBody} `, header, (sentAt + 10) * 1000)
  };
}
```

<!-- annotations -->
1. When Slack sent the request, in seconds.
2. What Slack puts in `x-slack-signature`.
3. Checks the same request at another time.

The test checks the answers: `true` at 10 seconds and at exactly 300, `false` at 301 seconds late or early, and `false` for a body with one more byte.

<details><summary>Source</summary>

`packages/gateway/src/adapters/slack.ts:20-46`: an empty secret, a missing header or a non-numeric timestamp fails before the signature is compared, and the compare is constant-time through `verifySecretToken`.

</details>

Slack's own worked example, from ["Verifying requests from Slack"](https://docs.slack.dev/authentication/verifying-requests-from-slack), passes this check ([vendor examples](end-to-end.md#check-against-the-vendors-published-examples)).

## What reaches the agent

`decodeSlackEvent(rawBody)` reads one `event_callback`:

| Slack sends | The gateway gets |
| --- | --- |
| A `message` event with `text`, `channel` and `user`, no `subtype` and no `bot_id` | A message: `chatId` is the channel, `userId` the user, `messageId` the `ts` |
| `channel_type: "im"` | `chatType: "dm"`: one session per conversation |
| `channel_type: "channel"`, or anything else | `chatType: "channel"` or `"group"`: one session per member |
| `thread_ts` | `threadId`: a thread gets a session of its own |
| Any other envelope or event, an edit, a join, a bot's post | Nothing: the webhook answers 200 `ignored` |
| A body that is not JSON | The webhook answers 400 |

The message's `ts` is its dedupe key, so an event Slack delivers twice runs the agent once, while the runner remembers it.

<details><summary>Source</summary>

`packages/gateway/src/adapters/slack.ts:96-125`.

</details>

**Thread context.** Unlike the gateway adapter on this page, the `omega serve` channel quotes a thread's [earlier messages](../../deploy/slack-channel.md#defaults-and-limits).

## Options

### `SlackAdapterOptions`

`createSlackAdapter(options)` is the outbound side of a Slack bot. Pass it as the `adapter` of the platform registration.

<!-- fields: SlackAdapterOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `botToken` | `string` | Yes | — | The bot token, sent as a bearer token. |
| `fetch` | `typeof fetch` | No | — | `fetch` for the Slack API. Defaults to the global `fetch`. |
| `format` | `"markdown"` \| `"plain"` | No | `"markdown"` | How the agent's Markdown is sent. `"markdown"` converts it to Slack mrkdwn through `formatMessage` and escapes `&`, `<` and `>`, so the agent's text cannot mention anyone or broadcast; `"plain"` sends text as it is. Defaults to `"markdown"`. |

<!-- /fields -->

- `botToken` is sent as `Authorization: Bearer <botToken>` on every call. A token without the `chat:write` scope, or a channel the bot is not in, makes Slack refuse the post; the adapter reports it as `success: false` with Slack's error code and does not throw.
- `fetch` replaces the global `fetch` for every call, for a proxy, logging or a test.

- `send` posts a message with `chat.postMessage`. When the inbound message was in a thread, the gateway passes its `threadId` and the reply is posted into that thread as `thread_ts`; otherwise it goes to the channel.
- `edit` changes a message, found by its `ts`, with `chat.update`. A brain that calls `onProgress` streams its answer this way.

<!-- include: examples/docs/integrations/channels/options/slack-adapter-options/adapter.ts#L3-L18 -->
```ts
import { createSlackAdapter } from "@omega/gateway";

export async function main(botToken = process.env.SLACK_BOT_TOKEN ?? "") {
  const apis: string[] = [];
  const slack = createSlackAdapter({
    botToken, // (1)
    fetch: async (url, init) => { // (2)
      apis.push(new URL(String(url)).pathname);
      return fetch(url, init);
    }
  });
  const sent = await slack.send("C0SUPPORT", "Checking order 88...", "1758700001.000100"); // (3)
  const edited = await slack.edit?.("C0SUPPORT", sent.messageId ?? "", "Order 88 left today.");
  const canType = slack.typing !== undefined;
  return { sent, edited, apis, maxMessageLength: slack.maxMessageLength, canType };
}
```

<!-- annotations -->
1. The bot token, sent as a bearer token.
2. Every call goes through this function; the test sees `/api/chat.postMessage` and `/api/chat.update`.
3. A message `ts` to reply to. It is not sent: the post goes to the channel.

The same registry can hold other platforms beside Slack. [Cookbook 63](../../../../examples/cookbook/63-slack-and-whatsapp-handlers/README.md) registers Slack and WhatsApp (`createWhatsAppAdapter`) on one server, with one runner.

<details><summary>Source</summary>

`packages/gateway/src/adapters/slack.ts:142-296`; `send` ignores the reply-to id and posts into `options.threadId` as `thread_ts` (`packages/gateway/src/adapters/slack.ts:225-232`), which `deliverStreaming` fills from the inbound message (`packages/gateway/src/delivery.ts:69-72`).

</details>

### Formatting

The agent writes Markdown, and Slack reads its own `mrkdwn`. With the default `format: "markdown"`, the reply is converted before it is sent:

| Markdown | Slack |
| --- | --- |
| `**bold**` | `*bold*` |
| `*italic*` or `_italic_` | `_italic_` |
| `~~struck~~` | `~struck~` |
| `[text](https://example.com)` | `<https://example.com\|text>` |
| `# Heading` | `*Heading*` |
| `- item` | `• item` |

Inline code and fenced code blocks stay code, without the language label. `&`, `<` and `>` in the agent's text are escaped, so a reply cannot post `<!channel>`, mention a user or add a link of its own. A link is kept only for an `http:`, `https:` or `mailto:` URL; any other stays as text. The reply is split into messages before it is converted, so a long reply splits between lines, and a message sent again after a restart is the same. Set `format: "plain"` to send the text as it is. Under `omega serve`, set `"format": "plain"` on the Slack entry.

## Limits

> [!WARNING]
> **Limits.**
> - The registry answers `202 accepted` and runs the turn in the background. A crash, deploy or serverless freeze before the turn ends loses that message: Slack will not retry. Use `ackFirst: false` or a durable queue if you cannot lose one.
> - Only plain text messages reach the agent: files, reactions, app mentions and slash commands do not.
> - There is no typing indicator.
> - Replies are sent as the message `text` only, without blocks or attachments.

## Related

<!-- cards -->
- [Messaging gateway](gateway.md): sessions, dedupe, pairing and the options of the runner.
- [Signed webhooks](signed-webhooks.md): the registry, its answers, and the options of a platform registration.
- [WhatsApp](whatsapp.md): the other Events-style platform, with a GET handshake.
- [Put an agent in Slack or WhatsApp](../../how-to/deploy/put-an-agent-in-slack-or-whatsapp.md): the task, step by step.
<!-- /cards -->
