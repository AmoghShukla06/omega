# Telegram
<!-- page: type=integration status=ready evidence=ci-replay vendor=telegram package=@omega/gateway import=@omega/gateway applies-to=sdk,cli live=experimental-unverified live-checked=2026-12-14 -->

Put an agent in Telegram. Run it behind a webhook with the gateway's Telegram adapter, long-poll the Bot API when you have no public URL, or run `omega gateway --platform telegram` to talk to your own agent from your phone.


## When to use

- **A support bot customers message on Telegram**, behind your HTTPS server: the [minimal example](#minimal-example).
- **A bot on a machine with no public URL**: [long polling](#without-a-public-url-long-polling).
- **Talking to your own agent from your phone**: [`omega gateway`](#talk-to-your-own-agent-omega-gateway).
- **Answers that appear as they are written**: [stream the reply](#stream-the-reply).

## When not to use

- **Inline mode, buttons, payments or files.** Only text messages are decoded; use a full bot framework such as [grammY](https://grammy.dev/) and call your agent from its handlers.
- **Layouts beyond Markdown.** Replies convert the agent's Markdown to Telegram's HTML style; for MarkdownV2, spoilers or custom layouts, send them from a [tool](../tools/index.md).
- **Many busy chats on one poller.** Polling handles one update at a time; use the [webhook](#run-it-as-a-server) instead.

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Webhook, checked by its secret token | yes | `verifyTelegramSecretToken` compares `x-telegram-bot-api-secret-token` in constant time |
| Long polling, with no public URL | yes | `createTelegramPoller` |
| Answer as a reply to the user's message | yes | `sendMessage` with `reply_parameters` |
| Stream the answer by editing it | yes | `editMessageText`, when the brain calls `onProgress` |
| Typing indicator | yes | `sendChatAction` |
| Groups and forum topics | yes | One session per member; a topic becomes the `threadId` |
| Text messages | yes | Other messages and update types are ignored |
| Long answers | yes | Split into messages of at most 4096 characters |
| Formatted replies | yes | The agent's Markdown becomes Telegram HTML (`parse_mode: "HTML"`); `format: "plain"` turns it off |

- **Import:** `import { createTelegramAdapter, createTelegramPoller } from "@omega/gateway"`.
- **Credentials:** a bot token from @BotFather, and for a webhook, a secret token you choose.
- **CLI variables:** `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USERS` ([Environment variables](../../reference/env.md#integrations)). The library reads none; you pass the token.
- **Behind it:** the [gateway runner](gateway.md) and the [webhook registry](signed-webhooks.md).
- **Reference:** [`@omega/gateway`](../../reference/packages/gateway.md) and [`omega gateway`](../../reference/cli/gateway.md).

<details><summary>Source</summary>

The adapter, the decoder and the poller are `packages/gateway/src/adapters/telegram.ts:20-592`: the secret-token check (`packages/gateway/src/adapters/telegram.ts:68-71`), the text-only decode (`packages/gateway/src/adapters/telegram.ts:42-57`), `reply_parameters` (`packages/gateway/src/adapters/telegram.ts:74-90`) and the 4096 limit (`packages/gateway/src/adapters/telegram.ts:23`). The adapter formats through `formatMessage` and sets `parse_mode` on text that holds markup (`packages/gateway/src/adapters/telegram.ts:127-266`).

</details>

## Set up

<!-- steps -->
### Create a bot

Message @BotFather with `/newbot` and save the token; keep Bot API URLs out of logs.

### Find the user ids to admit

A user id is `from.id`; a denied sender's id is passed to `onEvent` (`denied`) and printed by the CLI bot.

### Register a webhook, or skip to polling

Give Telegram an HTTPS URL and secret token, or skip for [long polling](#without-a-public-url-long-polling).

> [!CAUTION]
> Changes your bot's webhook at Telegram (`omega channels setup telegram` calls `setWebhook` and overwrites any earlier webhook URL on the bot).

Not run by CI — choose the command for your host:

- Library server (`/gateway/telegram/webhook`):

```text
curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
  -d url=https://bot.example.com/gateway/telegram/webhook -d secret_token=<your secret token>
```

- `omega serve` (`/channels/telegram/<entryId>`):

<!-- verified-by: packages/cli/src/channels-setup.test.ts -->
```text
omega channels setup telegram --url https://bot.example.com/channels/telegram/support \
  --token-env TELEGRAM_BOT_TOKEN --secret-env TELEGRAM_SECRET_TOKEN
```
<!-- /steps -->

## Minimal example

A webhook bot for one user. The example hands the registry one update directly; [Run it as a server](#run-it-as-a-server) puts it behind HTTP:

<!-- include: examples/docs/integrations/channels/telegram.ts#L3-L52 -->
```ts
import {
  TELEGRAM_PLATFORM,
  TELEGRAM_SECRET_TOKEN_HEADER,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createTelegramAdapter,
  decodeTelegramUpdate,
  verifyTelegramSecretToken
} from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export function createTelegramWebhook(botToken: string, secretToken: string) {
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "42" // (1)
  });
  const registry = createGatewayWebhookRegistry({ runner });
  registry.register({
    platform: TELEGRAM_PLATFORM,
    secret: secretToken, // (2)
    verify: verifyTelegramSecretToken,
    decode: decodeTelegramUpdate, // (3)
    adapter: createTelegramAdapter({ botToken }) // (4)
  });
  return registry;
}

export async function main(
  botToken = process.env.TELEGRAM_BOT_TOKEN ?? "",
  secretToken = "the-secret-token-you-gave-setWebhook"
) {
  const registry = createTelegramWebhook(botToken, secretToken);
  const update = {
    update_id: 9001,
    message: {
      message_id: 17,
      from: { id: 42, username: "ana" },
      chat: { id: 42, type: "private" },
      text: "Is order 88 shipped?"
    }
  };
  const result = await registry.handle({
    platform: TELEGRAM_PLATFORM,
    rawBody: JSON.stringify(update),
    header: (name) => (name === TELEGRAM_SECRET_TOKEN_HEADER ? secretToken : undefined) // (5)
  });
  await registry.settled(); // the 202 came first; wait for the reply to be sent
  console.log(`webhook answered ${result.status} ${JSON.stringify(result.body)}`);
  return result;
}
```

<!-- annotations -->
1. Only user 42 may talk to the agent. The brain is the support desk from the [gateway page](gateway.md#minimal-example).
2. The secret token you gave `setWebhook`. Telegram does not sign bodies; it sends this token back in a header.
3. Text messages become gateway messages; other updates are ignored with 200.
4. The outbound side: `sendMessage`, `editMessageText` and `sendChatAction`.
5. What Telegram sends with each update.

With the agent's model reply recorded and a stand-in for the Bot API, the run prints the webhook's answer and each Bot API call:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/telegram-output.ts -->
```text
webhook answered 202 {"ok":true,"status":"accepted"}
Bot API sendChatAction {"chat_id":"42","action":"typing"}
Bot API sendMessage {"chat_id":"42","text":"Yes: order 88 left the warehouse this morning.","reply_parameters":{"message_id":17}}
```

The webhook answers `202 accepted` at once. The reply goes out through the Bot API, not in the response, as a reply to the user's message (`reply_parameters`).

> [!NOTE]
> Tested in CI against fixture responses; CI does not call Telegram or the model vendor.

## Run it as a server

The registration behind `node:http`, for deploying behind HTTPS. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`, and give `setWebhook` the same secret token:

<!-- include: examples/docs/integrations/channels/telegram-server.ts#L3-L37 -->
```ts
import { once } from "node:events";
import { createServer } from "node:http";
import { TELEGRAM_PLATFORM } from "@omega/gateway";
import { createTelegramWebhook } from "./telegram.ts";

const MAX_BODY_BYTES = 1_000_000;

export async function main(env = process.env) {
  const registry = createTelegramWebhook(
    env.TELEGRAM_BOT_TOKEN ?? "",
    env.TELEGRAM_WEBHOOK_SECRET ?? "" // (1)
  );
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/gateway/telegram/webhook") {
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
      .handle({ platform: TELEGRAM_PLATFORM, rawBody, header })
      .catch(() => ({ status: 500, body: { ok: false } })); // (3)
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
  server.listen(Number(env.PORT ?? 8080)); // (4)
  await once(server, "listening");
  return server;
}
```

<!-- annotations -->
1. Without it, the registry answers every delivery with 503 without running the agent.
2. The bytes Telegram sent, joined before they are decoded, so a character split across two chunks survives. Capped at a million bytes.
3. Only an exception that rejects `handle` lands here. By default errors from `authorize`, `gate` and `sessionKey` go to `onDeliveryError`.
4. 8080 unless `PORT` says otherwise.

Run as its own process, with a local stand-in for the Bot API and the model, it answers one update sent with the secret token and refuses one sent without it:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/server-process.ts telegram -->
```text
signed   -> 202 {"ok":true,"status":"accepted"}
no token -> 401 {"ok":false,"reason":"invalid_signature"}
model saw: ["Is order 88 shipped?"]
telegram API sendChatAction (bot token in the path) {"chat_id":"42","action":"typing"}
telegram API sendMessage (bot token in the path) {"chat_id":"42","text":"Yes: order 88 left the warehouse this morning.","reply_parameters":{"message_id":17}}
```

The update without the token did not reach the model. [Test a channel bot end to end](end-to-end.md) explains the run.

<details><summary>Source</summary>

The registry answers every status itself (`packages/gateway/src/webhook-registry.ts:274-330`). With the default `ackFirst`, an exception from `authorize`, `gate`, `resolveAccount` or `sessionKey` happens after the 202: it goes to `onDeliveryError`, or to `console.error` without one, and does not reject `handle`. With `ackFirst: false` it rejects `handle` (`packages/gateway/src/runner.ts:198-245`), which the server answers with 500.

`examples/docs/integrations/channels/servers.test.ts` also checks a wrong token (401), an oversized body (413) and any other method or path (404); `servers-utf8.test.ts` sends a 210 KB message. `server-process.test.ts` runs the server as a process and checks the stand-in's bot token.

Live smoke test against Telegram: it shows typing, sends one message and edits it, and is skipped unless both variables are set.

**Status:** Experimental: not yet verified against the live service (status as of 2026-12-14). The smoke test has not been run: no bot token.

<!-- verified-by: packages/gateway/src/adapters/channels.live.test.ts -->
```text title="Not run by CI: needs a Telegram bot token"
TELEGRAM_BOT_TOKEN=123:abc TELEGRAM_TEST_CHAT_ID=42 \
  pnpm --filter ./packages/gateway exec vitest run src/adapters/channels.live.test.ts
```

</details>

## Stream the reply

A brain that calls `onProgress` streams its answer: the first call sends a message, and later calls edit it.

<!-- include: examples/docs/integrations/channels/telegram-streaming.ts#L3-L32 -->
```ts
import { agent, createOmega, createProviderFromModel } from "@omega/core";
import { type GatewayBrain } from "@omega/gateway";

export function createStreamingBrain(): GatewayBrain {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Support desk",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini"
      })
    ]
  });
  return {
    async runTurn({ sessionKey, text, onProgress }) {
      let soFar = "";
      const result = await app.run(text, {
        sessionId: sessionKey,
        onModelStreamEvent: (event) => { // (1)
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            soFar += event.content;
            onProgress?.(soFar); // (2)
          }
        }
      });
      return String(result.content);
    }
  };
}
```

<!-- annotations -->
1. The run's model events arrive live without an output-stage check or active final-answer verifier; otherwise, [publication follows checks](../../components/streaming.md#publication-after-checks).
2. The answer so far. The gateway applies only the newest text, so a fast stream does not flood the Bot API.

## Without a public URL: long polling

`createTelegramPoller` asks the Bot API for updates and answers through the same path as the webhook:

<!-- include: examples/docs/integrations/channels/telegram-poller.ts#L3-L18 -->
```ts
import { createGatewayRunner, createTelegramPoller } from "@omega/gateway";
import { createSupportBrain } from "./support-desk.ts";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  let replied!: () => void;
  const firstReply = new Promise<void>((resolve) => { replied = resolve; });
  const runner = createGatewayRunner({
    brain: createSupportBrain(),
    authorize: (source) => source.userId === "42",
    onEvent: (event) => { if (event.kind === "replied") replied(); }
  });
  const poller = createTelegramPoller({ botToken, runner }); // (1)
  if (!(await poller.start())) throw new Error("Telegram refused the bot token"); // (2)
  await firstReply;
  poller.stop(); // (3)
}
```

<!-- annotations -->
1. The poller builds its own Telegram adapter from the token.
2. `start()` calls `getMe` first, and resolves `false` when Telegram refuses the token. Otherwise the loop runs in the background.
3. The loop ends and its open poll is closed.

The poller handles each update to the end, reply included, before it asks for the next. One slow turn delays every chat.

The poller is built from exported pieces, which you can use on their own:

| Export | What it does |
| --- | --- |
| `parseTelegramUpdate(update)` | Turns an update object into a gateway message, or `undefined` for anything but a non-empty text message |
| `decodeTelegramUpdate(rawBody)` | The same from a raw body; throws when `update_id` is not a number |
| `buildSendMessageRequest(token, chatId, text, replyTo?)` | The `sendMessage` URL and body; `reply_parameters` only when `replyTo` is numeric |
| `pollTelegramOnce(deps, dispatch)` | One `getUpdates` call: dispatches each message and returns the next offset. Throws when Telegram answers `ok: false`; a message whose dispatch throws is not fetched again, so one bad message cannot stall the rest |
| `TELEGRAM_PLATFORM`, `TELEGRAM_SECRET_TOKEN_HEADER` | `"telegram"` and `"x-telegram-bot-api-secret-token"` |

<details><summary>Source</summary>

The poller is `packages/gateway/src/adapters/telegram.ts:384-487`, with `getMe` at `packages/gateway/src/adapters/telegram.ts:456-484` and one update at a time through `deliverStreaming` at `packages/gateway/src/adapters/telegram.ts:424-453`. `pollTelegramOnce` is `packages/gateway/src/adapters/telegram.ts:306-329`.

</details>

## Talk to your own agent: `omega gateway`

The CLI runs a Telegram bot for the users you name. It polls with `createTelegramPoller` and answers with the governed agent `omega chat` runs, in the directory you start it from.

<!-- verified-by: examples/cookbook/64-telegram-dm-bot/index.test.mjs -->
```bash
TELEGRAM_BOT_TOKEN=<token from @BotFather> node packages/cli/dist/index.js gateway --platform telegram --allow <your user id> --backend echo
```

`--backend echo` answers offline, to prove the wiring. Name a model backend for real answers.

<!-- output-of: node packages/cli/dist/index.js gateway --help -->
```text
omega gateway — run Omega as a bot you DM (self-hosted, local, one session per sender).

  omega gateway --platform telegram --allow <userId> [--backend <name>]
  omega gateway <connect|approve|status|disconnect|unpair>   gateway SERVER config (hosted); the local bot does not read it

  --platform <telegram>   messaging platform to serve; this command serves only telegram
  --allow <userId>        a Telegram user id this bot answers (repeat or comma-separate); every other sender is DENIED
  --backend <name>        model backend, as for `omega chat --backend` (e.g. echo, gateway)
  --session <id>          with one allowed user: resume this saved chat session for their DM (default gateway-<platform>-<userId>)
  --new-session           start fresh conversations for this run instead of resuming each sender's session
  --allow-all             refused: every admitted message runs the chat agent's tools in this directory
  --turn-timeout <sec>    abandon a turn that has not replied after this long (default 600, at most 2147483; 0 = no deadline)

  environment:
    TELEGRAM_BOT_TOKEN      required — the bot token from @BotFather
    TELEGRAM_ALLOWED_USERS  alternative to --allow (comma-separated, merged with --allow); ids are plain positive integers

  example:
    TELEGRAM_BOT_TOKEN=<botfather-token> omega gateway --platform telegram --allow <your-telegram-user-id>
```

It refuses to start, exits 1 and prints why, before it calls Telegram, when:

| You pass | It prints |
| --- | --- |
| No id, in neither `--allow` nor `TELEGRAM_ALLOWED_USERS` | `✗ pass --allow <your-telegram-user-id> (or set TELEGRAM_ALLOWED_USERS) — …` |
| `--session` with two or more ids, across `--allow` and `TELEGRAM_ALLOWED_USERS` | `✗ --session names one saved chat session, but 2 user ids are allowed (42, 43); …` |
| `--allow-all` | `✗ --allow-all is refused: …` |
| `--platform slack`, or any platform but `telegram` | `✗ platform "slack" is not served by omega gateway, which serves only "telegram". …` |
| No `TELEGRAM_BOT_TOKEN` | `✗ set TELEGRAM_BOT_TOKEN — create a bot with @BotFather and paste its token.` |
| `--turn-timeout` with no value, or above `2147483` | `✗ --turn-timeout takes a whole number of seconds …` or `✗ --turn-timeout is at most 2147483 seconds …` |
| Two or more ids, started from a directory that holds the Omega home (`cd ~` with `OMEGA_HOME` unset) | `✗ with more than one allowed user, each user's stores go under <home>/gateway, which is inside this working directory, … Set OMEGA_HOME to a directory outside the working directory, …` |

With a token Telegram refuses, it exits 1 after `getMe` with `couldn't connect`. While it runs:

- Each conversation gets its own session: a DM by chat, a group message by chat, sender and topic.
- Two or more ids give each user their own project and stores under the Omega home (0700); slash commands, `--solo` and store flags are refused, and so is an Omega home inside the start directory. Ids are plain positive integers.
- Turns run one at a time, at most 4 waiting or running per sender, stopped after 10 minutes (`--turn-timeout`). Tools run as your account in the start directory: stores separate recall, not file access.
- A tool call that needs approval is denied: nobody can answer in a chat.
- Conversations persist, and a restart resumes each.
- It prints one line when it replies, ignores a sender, or a turn fails, and stops with exit 0 on Ctrl-C or SIGTERM, after up to 5 seconds for the running turn.

> [!CAUTION]
> Without `--backend`, the model resolves as in `omega chat`. With `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` or `GOOGLE_APPLICATION_CREDENTIALS` set, that is Vertex AI, billed to the project of the first non-blank value in that order. Pass `--backend` on a server.

<details><summary>Source</summary>

The flags and variables are parsed at `packages/cli/src/gateway/gateway-config.ts:34-60`, and the `--allow-all` and `--session` refusals are `packages/cli/src/gateway/gateway-command.ts:50-60`. One runner per conversation, with each user's stores for two or more ids, is built at `packages/cli/src/gateway/gateway-command.ts:113-141`. The runner and poller are at `packages/cli/src/gateway/gateway-command.ts:149-181`, and a signal stops it at `packages/cli/src/gateway/gateway-command.ts:191-196`. The session ids are `packages/cli/src/gateway/gateway-sessions.ts:29-39`, and the turn queue, bound and deadline are `packages/cli/src/gateway/gateway-sessions.ts:203-247`. Each user's project and stores are `packages/cli/src/gateway/gateway-turn-policy.ts:91-107`, and `--session` and `--new-session` are applied at `packages/cli/src/gateway/gateway-turn-policy.ts:29-41` and `packages/cli/src/gateway/gateway-turn-policy.ts:59-82`. The denied approvals are `packages/cli/src/gateway/chat-turn.ts:72`. The Vertex default without `--backend` is `packages/cli/src/chat/backend-resolution.ts:349-454`. Cookbook 64's test checks the allowlist, two group members' separate conversations and memory across a restart, the refusals, the rejected token and the chat tools (`examples/cookbook/64-telegram-dm-bot/index.test.mjs:15-151`). `packages/cli/src/gateway/gateway-config.test.ts:105-136` checks the `--session` refusal and that two or more ids start the bot.

</details>

## Options

### `TelegramAdapterOptions`

`createTelegramAdapter(options)` is the outbound side of a Telegram bot. Pass it as the `adapter` of the platform registration; the poller builds its own.

<!-- fields: TelegramAdapterOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `botToken` | `string` | Yes | — | The bot token. |
| `fetch` | `typeof fetch` | No | — | Injected HTTP — defaults to global fetch. Tests pass a fake. |
| `format` | `"markdown"` \| `"plain"` | No | `"markdown"` | How the agent's Markdown is sent. `"markdown"` converts it to Telegram's HTML style through `formatMessage`; `send` and `edit` set `parse_mode: "HTML"` on text that holds markup, and a chunk Telegram cannot parse is sent once more as plain text without it. `"plain"` sends text as it is. Defaults to `"markdown"`. |

<!-- /fields -->

- `botToken` goes into every request URL, as the Bot API requires. A wrong token makes each call fail; the adapter reports `success: false` with Telegram's description rather than throwing.
- `fetch` replaces the global `fetch` for every call, for a proxy, logging or a test. Log the URL only after removing the token, as the example does.

The adapter sends up to 4096 characters. With the default `format: "markdown"`, the gateway converts the agent's Markdown to Telegram's HTML style first: `**bold**` becomes `<b>`, `*italic*` becomes `<i>`, `~~struck~~` becomes `<s>`, code becomes `<code>` or `<pre>`, a quote becomes `<blockquote>`, `[text](url)` becomes `<a href>` for an `http:`, `https:` or `mailto:` URL, a heading becomes bold and a list item starts with `•`. Code inside bold, italic, strikethrough or a link is shown as text, as Telegram does not nest code there. Every other `<`, `>` and `&` is escaped. `send` and `edit` set `parse_mode: "HTML"` only on text that holds markup, so plain text goes exactly as before. If Telegram answers that it cannot parse the entities, that one message is sent once more as plain text, with each link written `text (url)`. `format: "plain"` turns the conversion off. `send` replies to the message id it is given, when that id is a number. An `edit` that Telegram answers with "message is not modified" counts as success. `typing` does not fail.

<!-- include: examples/docs/integrations/channels/options/telegram-adapter-options/adapter.ts#L2-L17 -->
```ts
import { createTelegramAdapter } from "@omega/gateway";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  const log: string[] = [];
  const telegram = createTelegramAdapter({
    botToken, // (1)
    fetch: async (url, init) => { // (2)
      log.push(String(url).replace(botToken, "<token>"));
      return fetch(url, init);
    }
  });
  const sent = await telegram.send("42", "Checking order 88...", "17"); // (3)
  const edited = await telegram.edit?.("42", sent.messageId ?? "", "Order 88 left today.");
  await telegram.typing?.("42");
  return { sent, edited, log, maxMessageLength: telegram.maxMessageLength };
}
```

<!-- annotations -->
1. The token from @BotFather.
2. Every call goes through this function; the test sees three URLs, with the token removed.
3. A reply to message 17, sent as `reply_parameters: { message_id: 17 }`.

### `TelegramPollerOptions`

<!-- fields: TelegramPollerOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `botToken` | `string` | Yes | — | The bot token. |
| `runner` | `GatewayRunner` | Yes | — | The shared runner — the poller drives it, then sends the reply through `createTelegramAdapter`. |
| `fetch` | `typeof fetch` | No | — | `fetch` for the Bot API. Defaults to the global `fetch`. |
| `timeoutSec` | `number` | No | `30` | Long-poll timeout in seconds (Telegram holds the request open this long). Default 30. |
| `errorBackoffMs` | `number` | No | — | Backoff (ms) after a poll error (a failed fetch, or an `ok: false` answer such as 409/401) before retrying. Default 1000. |
| `startupRetries` | `number` | No | — | Number of bounded retries for a network failure while validating the token. Default 2; auth failures are not retried. |
| `statusIntervalMs` | `number` | No | — | Do not report the same poll error more often than this interval. A changed cause is reported immediately. Default 10000. |
| `sleep` | `(ms: number) => Promise<void>` | No | — | Injected sleep (tests pass immediate). Default: real setTimeout. |
| `onDispatchError` | `(event: MessageEvent, error: unknown) => void` | No | — | Called when a message's dispatch throws (the message is dropped, at-most-once), so the loss is observable. |
| `onStatus` | `(status: TelegramPollerStatus) => void` | No | — | Called for startup, connection, and reconnect diagnostics. A throwing callback is ignored. |
| `concurrentDispatch` | `boolean` | No | — | Start each message's delivery without waiting for earlier ones (default false), so a slow turn does not hold later messages. An update is confirmed to Telegram only once its delivery and every earlier one have settled. |

<!-- /fields -->

`onDispatchError` is called with the message and the error when handing a message to the runner throws. That message is dropped (at most once), so log or count the loss here; it has no default, and an error it throws is ignored.

- `botToken` and `runner` are required: the token for the Bot API, and the gateway runner that decides access and runs the agent.
- One poller runs at a time: calling `start()` twice does not start a second loop (Telegram would answer the second with 409).
- `fetch` is used for `getMe`, `getUpdates` and every reply, and defaults to the global `fetch`.
- `timeoutSec` is how long Telegram may hold each `getUpdates` open when there is nothing to send, 30 seconds by default. A longer wait means fewer requests; each poll asks only for `message` updates.
- `errorBackoffMs` is the wait after a failed poll, 1000 ms by default. A poll fails when the request fails, or when Telegram answers `ok: false`: 409 when another process polls the same bot, 401 when the token is revoked. The poller waits, retries forever and prints nothing.
- `startupRetries` is how many times a network failure while checking the token (`getMe`) is retried before `start()` fails, 2 by default. A rejected token is never retried.
- `onStatus` receives each connection state: `connecting`, `connected`, `reconnecting` (with the error and when the next try is) and `failed`. It has no default, and a callback that throws is ignored. `statusIntervalMs` (default 10,000) keeps the same poll error from being reported more often than that; a changed error is reported at once.
- `sleep` performs that wait, `setTimeout` by default. Replace it in tests, or to log each retry.
- `concurrentDispatch: true` hands each new message to the runner at once instead of after the previous reply, so the runner's brain sees every waiting message (`omega gateway` uses it to bound each sender's queue). The poller then asks Telegram from the oldest message whose reply has not settled, and skips the ones it already started, so nothing is confirmed before it is answered: after a crash, Telegram sends that message, and any later one answered after it, again. While a reply is running, a poll that brought nothing new waits for a reply to settle, or one second, before asking again.

<!-- include: examples/docs/integrations/channels/options/telegram-poller-options/poller.ts#L2-L29 -->
```ts
import { createGatewayRunner, createTelegramPoller } from "@omega/gateway";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  let polls = 0;
  const waits: number[] = [];
  let replied!: () => void;
  const firstReply = new Promise<void>((resolve) => { replied = resolve; });
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }) => `You said: ${text}` },
    authorize: () => true,
    onEvent: (event) => { if (event.kind === "replied") replied(); }
  });
  const poller = createTelegramPoller({
    botToken,
    runner,
    fetch: async (url, init) => { // (1)
      if (String(url).includes("/getUpdates")) polls += 1;
      return fetch(url, init);
    },
    timeoutSec: 50, // (2)
    errorBackoffMs: 5_000, // (3)
    sleep: async (ms) => { waits.push(ms); } // (4)
  });
  await poller.start();
  await firstReply;
  poller.stop();
  return { polls, waits };
}
```

<!-- annotations -->
1. Every Bot API call goes through here; the test counts three polls.
2. Each `getUpdates` carries `timeout=50`.
3. The wait after each failed poll.
4. The test's stand-in answers 409 twice before the update, so `waits` is `[5000, 5000]`.

<details><summary>Source</summary>

The adapter is `packages/gateway/src/adapters/telegram.ts:127-266`, with the "not modified" case at `packages/gateway/src/adapters/telegram.ts:206-209`. The poller's defaults are `packages/gateway/src/adapters/telegram.ts:385-390`, the retry loop is `packages/gateway/src/adapters/telegram.ts:432-453`, and the `getUpdates` URL is `packages/gateway/src/adapters/telegram.ts:307`.

</details>

### `pollTelegramOnce` input

`pollTelegramOnce(deps, dispatch)` makes one `getUpdates` call and passes each text message to `dispatch`. Use it for a polling loop of your own, such as one handling several chats at a time. `deps` takes four fields, all required:

- `fetch` makes the call. Unlike the poller's, it has no default.
- `botToken` goes into the request URL.
- `offset` is the first update id to ask for. The call returns one more than the highest update id in the batch, or the `offset` you passed when the batch was empty; pass that to the next call. When `dispatch` throws, the call reports it to `onDispatchError` and moves on: that message is not fetched again, so one bad message cannot stall the rest.
- `timeoutSec` is sent as `timeout`: how long Telegram holds the request open when there are no updates. 0 answers at once.

A Telegram answer with `ok: false` throws, with Telegram's error code and description.

<!-- include: examples/docs/integrations/channels/options/telegram-poll-once-deps/poll-once.ts#L2-L16 -->
```ts
import { pollTelegramOnce, type MessageEvent } from "@omega/gateway";

export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  const received: MessageEvent[] = [];
  const offsets: number[] = [];
  let offset = 0;
  for (let round = 0; round < 2; round += 1) {
    offset = await pollTelegramOnce(
      { fetch, botToken, offset, timeoutSec: 0 }, // (1)
      async (event) => { received.push(event); } // (2)
    );
    offsets.push(offset); // (3)
  }
  return { offsets, received };
}
```

<!-- annotations -->
1. The global `fetch`, and no long-poll wait.
2. Called once per text message; an update without text is skipped.
3. The test's stand-in holds updates 700 and 701: both rounds return 702, and the second asks from 702.

<details><summary>Source</summary>

`pollTelegramOnce` is `packages/gateway/src/adapters/telegram.ts:306-329`, and its input is `packages/gateway/src/adapters/telegram.ts:269-280`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The webhook answers `202` before the turn runs, so a crash or deploy before it ends loses that update: Telegram does not resend it. Use `ackFirst: false` or a durable queue if you cannot lose one.
> - Only text reaches the agent; edited messages are ignored. [`omega serve` reads attachments](../../deploy/telegram-channel.md#photos-documents-and-voice-notes).
> - The poller handles one update at a time, and retries a failing poll forever; only `onStatus` hears of it.
> - In the poller, a message whose `authorize`, `gate`, `resolveAccount` or `sessionKey` call throws is dropped, not retried; set `onDispatchError` to see it.
> - The Telegram secret token authenticates Telegram, not the sender: access control is the runner's `authorize` or `gate`.

<details><summary>Source</summary>

A dispatch that throws is passed to `onDispatchError`, and `pollTelegramOnce` still returns the offset past its update, so the message is not fetched again (`packages/gateway/src/adapters/telegram.ts:306-329`). A poll that throws makes the loop wait and poll again; only `onStatus` hears of it (`packages/gateway/src/adapters/telegram.ts:432-453`). The runner computes the session key and remembers the message id before the access check; when `gate`, `authorize` or `resolveAccount` throws, it forgets the id and throws out of `handle` (`packages/gateway/src/runner.ts:198-245`).

</details>

## Related

<!-- cards -->
- [Messaging gateway](gateway.md): sessions, dedupe, pairing and the options of the runner.
- [Run a Telegram bot](../../how-to/deploy/run-a-telegram-bot.md): the task, step by step.
- [Run a messaging bot as a service](../../deploy/gateway-bot.md): keeping `omega gateway` running unattended.
- [Cookbook 64](../../../../examples/cookbook/64-telegram-dm-bot/README.md): the real command against a stand-in Bot API.
- [`omega serve --channels-config`](../../deploy/telegram-channel.md): a deployed entry.
<!-- /cards -->
