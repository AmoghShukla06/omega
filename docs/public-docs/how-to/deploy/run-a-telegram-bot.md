# Run a Telegram bot
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/run-a-telegram-bot.test.ts applies-to=cli,gateway -->

Talk to your own agent from Telegram on your phone, through a bot that `omega gateway` runs on your machine with no public URL.

## When to use

- **Your agent on your phone**, no server or public URL ([steps](#steps)).
- **Only you, or a few people you name** ([Allow yourself](#allow-yourself)).
- **Any OpenAI-compatible model** ([Give it a model](#give-it-a-model)).

<details><summary>Source</summary>

A key-gated live test runs `omega gateway` against the real Bot API: `OMEGA_DOCS_LIVE=1 TELEGRAM_BOT_TOKEN=... TELEGRAM_TEST_CHAT_ID=... node --import tsx --test examples/docs/how-to/deploy/hd/channels.live.test.ts`. It has not been run: no Telegram token was available.

</details>

## When not to use

- **Strangers should ask to join** ([Pair users with a bot](pair-users-with-a-bot.md)).
- **Slack or WhatsApp** ([Put an agent in Slack or WhatsApp](put-an-agent-in-slack-or-whatsapp.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md). On this page `omega` is `node packages/cli/dist/index.js`.
- A Telegram account.
- [Telegram](../../integrations/channels/telegram.md#talk-to-your-own-agent-omega-gateway) describes what the command does with each message.

## Steps

<!-- steps -->
### Create a bot

Message @BotFather in Telegram, send `/newbot`, and keep the token. In the terminal where the bot will run:

<!-- verified-by: examples/docs/how-to/deploy/hd/run-a-telegram-bot.test.ts -->
```bash
export TELEGRAM_BOT_TOKEN="<token from @BotFather>"
```

### Find your user id

Start the bot with a placeholder id and the offline `echo` backend, then send the bot any message from your phone:

<!-- verified-by: examples/docs/how-to/deploy/hd/run-a-telegram-bot.test.ts -->
```bash
omega gateway --platform telegram --allow 1 --backend echo
```

The bot answers only the placeholder, so it ignores you and prints your id: `· ignored a message from non-allowlisted user <your id>`. Stop it with Ctrl-C.

### Allow yourself

<!-- verified-by: examples/docs/how-to/deploy/hd/run-a-telegram-bot.test.ts -->
```bash
omega gateway --platform telegram --allow <your user id> --backend echo
```

Message the bot again. It answers `Echo: ` and your text, with no model involved.

### Give it a model

`--backend gateway` answers with any OpenAI-compatible endpoint:

<!-- verified-by: examples/docs/deploy/gateway-bot/bot.test.ts -->
```bash
export OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=my-model
omega gateway --platform telegram --allow <your user id> --backend gateway
```

`--backend` takes the names `omega chat --backend` takes; [Run a messaging bot as a service](../../deploy/gateway-bot.md#options) lists what each one reads.

> [!CAUTION]
> Without `--backend`, the bot picks a backend as `omega chat` does. With `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` or `GOOGLE_APPLICATION_CREDENTIALS` set, that is Vertex AI, billed to that Google Cloud project.
<!-- /steps -->

<details><summary>Source</summary>

Before starting, the command requires a Telegram bot token and at least one allowed user id, and refuses `--allow-all` (`packages/cli/src/gateway/gateway-config.ts:34-59`, `packages/cli/src/gateway/gateway-command.ts:55-57`, `packages/cli/src/gateway/gateway-command.ts:101-108`). It creates the allowlisted runner and Telegram poller (`packages/cli/src/gateway/gateway-command.ts:151-165`), then starts the poller and reports connection failure (`packages/cli/src/gateway/gateway-command.ts:167-172`) or, once its stop handlers are in place, readiness (`packages/cli/src/gateway/gateway-command.ts:175-180`). The `echo` backend answers from the last user message (`packages/core/src/models.ts:611-620`). `--backend` uses the chat backend names (`packages/cli/src/gateway/gateway-command.ts:35`); with none named, the Vertex fallback is selected only when a credential path is present and backend resolution succeeds (`packages/cli/src/chat/backend-resolution.ts:449-498`, `packages/cli/src/chat/vertex-backend.ts:136-138`).

</details>

## Check that it works

The check runs the built `omega gateway` twice against a stand-in Telegram Bot API, with the placeholder id and then the id it printed; user 42 sends one message each time. It needs no token, key or network:

<!-- verified-by: examples/docs/how-to/deploy/hd/run-a-telegram-bot.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/run-a-telegram-bot-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/run-a-telegram-bot-check.ts timeout=60 -->
```text
$ omega gateway --platform telegram --allow 1 --backend echo
  ✓ live on telegram as echo · allowlist: 1
  · ignored a message from non-allowlisted user 42
omega gateway — stopped.
exit code 0
$ omega gateway --platform telegram --allow 42 --backend echo
  ✓ live on telegram as echo · allowlist: 42
  ↳ replied to 42
omega gateway — stopped.
exit code 0
the bot sent 42: Echo: hello bot
```

The first run ignores the message; the second replies to user 42. Both stop cleanly on `SIGTERM` with exit 0.

## Variations

<!-- tabs -->
<!-- tab: Keep it running -->
Run it under a supervisor, in its own directory, with an explicit `--backend`: [Run a messaging bot as a service](../../deploy/gateway-bot.md).
<!-- tab: More than one user -->
Name each user with `--allow`; `--allow-all` is refused:

<!-- verified-by: examples/docs/how-to/deploy/hd/run-a-telegram-bot.test.ts -->
```bash
omega gateway --platform telegram --allow <your user id>,<their user id> --backend echo
```

Each user has their own conversation, in a DM and in each group; a restart resumes every one.

With two or more ids, each user gets a 0700 directory under the Omega home (`~/.omega` by default), outside the working directory, for their sessions, saved facts and society brain. An Omega home inside the working directory (your home directory with `OMEGA_HOME` unset) makes the bot exit 1: set `OMEGA_HOME` elsewhere.

Name only users who trust each other. The bot exits 1 with `--session-store`, `--memory-store`, `--brain-dir` or `--solo`, and refuses `/` messages.

> [!NOTE]
> Going from one id to two or more starts new conversations and memory for every user, yours included. One id again brings yours back.

For strangers who ask to join: [Pair users with a bot](pair-users-with-a-bot.md).
<!-- tab: With a public URL -->
With a public HTTPS URL, Telegram can push updates to a webhook instead of being polled: [Telegram: run it as a server](../../integrations/channels/telegram.md#run-it-as-a-server). To register the webhook for a deployed agent, run `omega channels setup telegram --url <https url> --token-env <NAME> --secret-env <NAME>`; it reads both secrets from those variables, asks only for the update kinds the adapter decodes, reads the webhook back and prints the host and path, whether it matches, the pending update count and the last error date, not a secret or an error text. It exits 1 when the webhook does not match.
<!-- /tabs -->

<details><summary>Source</summary>

Every id from `--allow` and `TELEGRAM_ALLOWED_USERS` is admitted (`packages/cli/src/gateway/gateway-config.ts:38`). A DM's session is named after its chat, and a group message's after its chat, sender and topic (`packages/cli/src/gateway/gateway-sessions.ts:29-39`). Session ids are stable, so a restart resumes each conversation (`packages/cli/src/gateway/gateway-sessions.ts:8-11`). `--session` with more than one allowed id is refused (`packages/cli/src/gateway/gateway-command.ts:58-60`). With more than one allowed id, each sender's runner gets their own project and directory (`packages/cli/src/gateway/gateway-command.ts:127-131`). Each user's directory is `gateway/<workspace digest>/telegram-user-<id>-<digest>/` under the Omega home, and their project is `<project>-telegram-user-<id>`; `<project>` is `--project` or `--workspace-id`, else the directory name. The project name and the directory name are built in `packages/cli/src/gateway/gateway-turn-policy.ts:91-107`, and `<project>` in `packages/cli/src/chat/agent-runtime.ts:987-1003`. The runner's args drop the operator's store flags and `--solo`, then point the session store, memory store and brain into that directory (`packages/cli/src/gateway/gateway-turn-policy.ts:67-82`). The keyless check reads each user's session index from their own directory (`examples/docs/how-to/deploy/hd/run-a-telegram-bot.test.ts:69-89`). A message that starts with `/` gets the refusal and reaches no runner (`packages/cli/src/gateway/gateway-command.ts:139-140`, `packages/cli/src/gateway/gateway-sessions.ts:205-207`, `packages/cli/src/gateway/gateway-turn-policy.ts:146-148`). With one id, the runner keeps the operator's args (`packages/cli/src/gateway/gateway-turn-policy.ts:73`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Separate conversations separate recall, not file access: every allowed user's tools run as your account in one working directory, so a shell can open any file you can, other users' stores included. [Details](../../help/known-issues.md#per-sender-telegram-sessions-separate-recall-not-file-access)
> - A user's saved facts are recalled in their group turns, where everyone sees the reply.
> - Turns run one at a time. A turn is abandoned after 10 minutes (`--turn-timeout`), and a sender may have 4 requests waiting or running.
> - A tool call that needs approval is denied: nobody can answer a prompt in a chat.

<details><summary>Source</summary>

One working directory and one turn at a time for every session: `packages/cli/src/gateway/gateway-sessions.ts:12-14`, `packages/cli/src/gateway/gateway-sessions.ts:208-213`, `packages/cli/src/gateway/gateway-sessions.ts:41-54`, `packages/cli/src/gateway/gateway-command.ts:39`. `--allow-all` refusal: `packages/cli/src/gateway/gateway-command.ts:50-57`. Approvals are denied in a DM: `packages/cli/src/gateway/chat-turn.ts:72`.

</details>

## If something goes wrong

- **`✗ set TELEGRAM_BOT_TOKEN — create a bot with @BotFather and paste its token.`** The variable is not set in the shell that runs the bot.
- **`✗ couldn't connect — check TELEGRAM_BOT_TOKEN (is it the real @BotFather token?).`** Telegram refused the token. Copy it again from @BotFather.
- **`✗ --session names one saved chat session, but 2 user ids are allowed …`** `--session` works with one allowed id: drop it, or allow exactly one.
- **The bot is live but does not answer.** Another process polls with the same token, or your id is not the one after `--allow` ([Run a messaging bot as a service](../../deploy/gateway-bot.md)).

## Related

<!-- cards -->
- [Telegram](../../integrations/channels/telegram.md): the adapter, the poller and every option.
- [Run a messaging bot as a service](../../deploy/gateway-bot.md): the same bot, unattended.
- [Cookbook 64](../../../../examples/cookbook/64-telegram-dm-bot/README.md): the bot driven from a test.
- [CLI reference: `omega gateway`](../../reference/cli.md#omega-gateway): the full help text.
<!-- /cards -->
