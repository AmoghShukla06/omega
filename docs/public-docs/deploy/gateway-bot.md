# Run a messaging bot as a service
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/gateway-bot/bot.test.ts applies-to=cli,gateway -->

Keep `omega gateway` answering your Telegram messages unattended on a machine you control, with a fixed backend, a directory of its own, and a clean stop and restart.

## When to use

- **A Telegram bot that answers you all day.** Run it under a supervisor ([Run it under a supervisor](#run-it-under-a-supervisor)).
- **A machine with no public URL.** The bot long-polls, so it needs outbound HTTPS only ([Start it in its own directory](#start-it-in-its-own-directory-with-an-explicit-backend)).
- **A conversation written to a session store.** Read [Stop and restart it](#stop-and-restart-it) for how to reopen a recorded conversation.

<details><summary>Source</summary>

`examples/docs/deploy/gateway-bot/bot.live.test.ts` runs the built bot on a real local model, with the fake Telegram Bot API: `OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:0.5b node --import tsx --test examples/docs/deploy/gateway-bot/bot.live.test.ts`. CI does not run it. In a recorded run on Ollama `qwen2.5:0.5b`, the first run was told "my order number is 1042" and stopped with exit 0. After the restart, asked for the number, the bot answered `1042`. `examples/docs/deploy/gateway-bot/bot.telegram.live.test.ts` runs the bot against the real Telegram Bot API: it checks the token with `getMe`, then the gateway answers one message and Telegram delivers the reply to your private chat with the bot. A bot cannot message itself, so that one incoming message is handed to the gateway in place of `getUpdates`; every call back to Telegram is real. Run it with `OMEGA_DOCS_LIVE=1 TELEGRAM_BOT_TOKEN=<token> TELEGRAM_TEST_CHAT_ID=<your user id> node --import tsx --test examples/docs/deploy/gateway-bot/bot.telegram.live.test.ts`. It has not been run, for lack of a bot token: the Bot API side is tested only against the fake.

Cold runner defaults: `packages/cli/src/gateway/gateway-sessions.ts:46-48`, `packages/cli/src/gateway/gateway-sessions.ts:100-101`.

</details>

## When not to use

- **Your first bot.** Start with [Run a Telegram bot](../how-to/deploy/run-a-telegram-bot.md).
- **Slack or WhatsApp.** See [Put an agent in Slack or WhatsApp](../how-to/deploy/put-an-agent-in-slack-or-whatsapp.md).
- **Users who must not share one directory.** The agent's tools act in one directory for everyone; serve them from your own server ([Embed an agent in a Node server](embed-in-a-node-server.md)).

## Before you start

- A built checkout, with `omega` set up as the shell function from [Installation](../get-started/installation.md#check-your-setup).
- A bot token from Telegram's @BotFather and your numeric Telegram user id. [Run a Telegram bot](../how-to/deploy/run-a-telegram-bot.md) covers the first run.
- A model: an OpenAI-compatible endpoint, or a vendor credential saved with `omega login`.
- A process supervisor, such as systemd, launchd or a container runtime with a restart policy.

## Steps

<!-- steps -->
### Start it in its own directory, with an explicit backend

<!-- verified-by: examples/docs/deploy/gateway-bot/bot.test.ts -->
```bash
mkdir -p ~/omega-bot && cd ~/omega-bot
export TELEGRAM_BOT_TOKEN="<token from @BotFather>"
export OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=my-model
omega gateway --platform telegram --allow <your user id> --backend gateway
```

The bot long-polls Telegram, so the machine needs outbound HTTPS only: no public URL and no open port. It keeps the conversation in `.omega/` under the directory you start it from, and the agent's tools act in that directory.

Pass `--backend` explicitly. Without it the bot picks a backend the way `omega chat` does, and with `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` or `GOOGLE_APPLICATION_CREDENTIALS` set, that is Vertex AI. The first non-blank one selects the credential file; billed calls use `GOOGLE_CLOUD_PROJECT` when non-blank, else that file's `project_id`.

### Run it under a supervisor

Keep the start script, which holds the token, readable only by you and outside the agent's working directory:

<!-- verified-by: examples/docs/deploy/gateway-bot/supervisor.test.ts -->
```bash
mkdir -p ~/omega-bot ~/.config/omega-gateway
touch ~/.config/omega-gateway/start.sh
chmod 700 ~/.config/omega-gateway/start.sh
```

Put this in it. `PATH` must reach `node` and a real [`omega` command](../get-started/cli-workflows.md#an-omega-command-for-scripts-and-ci), not the shell function:

<!-- verified-by: examples/docs/deploy/gateway-bot/supervisor.test.ts -->
```sh
#!/bin/sh
export PATH="$HOME/.local/bin:<directory of node>:/usr/bin:/bin"
export TELEGRAM_BOT_TOKEN="<token from @BotFather>"
export OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=my-model
cd "$HOME/omega-bot" || exit 1
exec omega gateway --platform telegram --allow <your user id> --backend gateway
```

Save your system's definition:

| | Linux (systemd) | macOS (launchd) |
| --- | --- | --- |
| Save as | `~/.config/systemd/user/omega-gateway.service` | `~/Library/LaunchAgents/com.omega.gateway.plist`, with your home directory for `/Users/you` |
| Start, now and at login | `systemctl --user enable --now omega-gateway` | `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.omega.gateway.plist` |
| Stop | `systemctl --user stop omega-gateway` | `launchctl bootout gui/$(id -u)/com.omega.gateway` |
| Run while logged out | `loginctl enable-linger`, once | Not with a user agent |
| After a failure | Restarts in 5 seconds | Restarts, at most every 10 seconds |

<!-- verified-by: examples/docs/deploy/gateway-bot/supervisor.test.ts -->
```ini
[Unit]
Description=Omega Telegram gateway

[Service]
ExecStart=%h/.config/omega-gateway/start.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

<!-- verified-by: examples/docs/deploy/gateway-bot/supervisor.test.ts -->
```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.omega.gateway</string>
  <key>ProgramArguments</key><array><string>/Users/you/.config/omega-gateway/start.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>/Users/you/Library/Logs/omega-gateway.log</string>
  <key>StandardErrorPath</key><string>/Users/you/Library/Logs/omega-gateway.log</string>
</dict>
</plist>
```

Any other supervisor must set `HOME` and stop the bot with `SIGTERM`.

Run one copy per token. When Telegram refuses a second poller, the bot silently retries every second, so it looks live but receives nothing.

### Stop and restart it

<!-- verified-by: examples/docs/deploy/gateway-bot/bot.test.ts -->
```bash
kill -TERM <pid of omega gateway>
```

`SIGTERM`, or Ctrl-C, stops polling, prints `omega gateway — stopped.` and exits 0. Allow 10 seconds: the running turn gets 5, and Telegram resends unanswered messages. The next start in the same directory resumes each conversation from `.omega/`; your DM is the session `gateway-telegram-<your id>`. `--new-session` starts fresh conversations for one run. With one allowed id, `--session <id>` uses another saved session.
<!-- /steps -->

<details><summary>Source</summary>

The working directory: `packages/cli/src/gateway/gateway-command.ts:110`. The saved sessions and the two flags: `packages/cli/src/gateway/gateway-command.ts:116`, `packages/cli/src/gateway/gateway-command.ts:126`, `packages/cli/src/gateway/gateway-sessions.ts:34-39`, `packages/cli/src/gateway/gateway-turn-policy.ts:25-41`. Long polling, with no server of its own: `packages/gateway/src/adapters/telegram.ts:348`, `packages/gateway/src/adapters/telegram.ts:445-446`. The backend chosen when none is named: `packages/cli/src/chat/backend-resolution.ts:380-393`. Credential resolution and the separate project override: `packages/core/src/vertex-credentials.ts:3-18`, `packages/cli/src/chat/vertex-backend.ts:92-107`. The stop: `packages/cli/src/gateway/gateway-command.ts:180-187`. The poller's silent retry: `packages/gateway/src/adapters/telegram.ts:351`, `packages/gateway/src/adapters/telegram.ts:448-450`, `packages/gateway/src/adapters/telegram.ts:367-385`. The resumed conversation after a restart, and `--new-session`, are asserted in `examples/docs/deploy/gateway-bot/bot.test.ts`.

</details>

## Check that it works

The check script runs the bot twice in one directory, as a supervisor restarts it, against a fake Telegram Bot API and a scripted model. In the first run you and a stranger each send a message:

<!-- verified-by: examples/docs/deploy/gateway-bot/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/gateway-bot/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/gateway-bot/check.ts -->
```text
$ omega gateway --platform telegram --allow 42 --backend gateway   (run 1)
✓ live on telegram as my-model · allowlist: 42
· ignored a message from non-allowlisted user 99
↳ replied to 42
omega gateway — stopped.
sent to 42: I have 1 message(s) from you. The first: "My order number is 1042.".
exit code 0
state in .omega/: chat-memory.json, chat-memory.json.key, chat-memory.json.tombstones.json, chat-sessions.v2
$ omega gateway --platform telegram --allow 42 --backend gateway   (run 2, same directory)
✓ live on telegram as my-model · allowlist: 42
↳ replied to 42
omega gateway — stopped.
sent to 42: I have 2 message(s) from you. The first: "My order number is 1042.".
exit code 0
```

The scripted model reports how many of your messages it was shown. After the restart it has both: the conversation resumed.

## What the bot does with each message

- **Only allowed users are answered.** Any other user id does not reach the agent. The console prints `ignored a message from non-allowlisted user <id>`.
- **One conversation per sender.** DMs and group members get separate conversations. Turns are serial; no reply after 10 minutes abandons one (`--turn-timeout <seconds>`). A sender may have 4 requests; the next gets a fixed line.
Cold runners expire after 30 minutes; at most 64 stay resident. Set session-brain limits to 0 to disable either.
- **No approvals.** A DM cannot answer an approval prompt, so every tool call that needs approval is denied. Tools that need none run.
- **No repeats.** The same Telegram message delivered twice is answered once. The bot remembers the last 4,096 message ids.
- **Failure details are withheld.** When a turn fails, the chat gets only a fixed headline, such as `Message failed.`. The bot's terminal shows that headline, any fix hint and `Details withheld.`, not the provider's error or your endpoint's URL. It keeps polling.

<details><summary>Source</summary>

The allowlist and the console lines: `packages/cli/src/gateway/gateway-config.ts:63-68`, `packages/cli/src/gateway/gateway-command.ts:152-167`. One session per sender, one turn at a time: `packages/cli/src/gateway/gateway-sessions.ts:34-39`, `packages/cli/src/gateway/gateway-sessions.ts:42-52`, `packages/cli/src/gateway/gateway-sessions.ts:209-245`. Approvals denied: `packages/cli/src/gateway/chat-turn.ts:72`. The failure line and the terminal copy: `packages/cli/src/gateway/gateway-turn-policy.ts:156-163`, `packages/cli/src/gateway/chat-turn.ts:87-89`. Repeats: `packages/gateway/src/runner.ts:21`. The failed-call reply is asserted in `examples/docs/deploy/gateway-bot/bot.test.ts`.

</details>

## Options

| Flag or variable | Default | What it does |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | required | The bot token from @BotFather |
| `--allow <userId>` | required | A Telegram user id the bot answers. Repeat it, or pass a comma list |
| `TELEGRAM_ALLOWED_USERS` | unset | Comma-separated ids, merged with `--allow` |
| `--allow-all` | refused | Exits 1: every admitted message runs the agent's tools in this directory, so name each user |
| `--platform <name>` | `telegram` | The messaging platform. Only `telegram` is accepted |
| `--turn-timeout <seconds>` | `600` | Abandons a turn that has not replied after this long. `0` turns the deadline off; above `2147483` exits 1 |
| `--backend <name>` | resolved as for `omega chat` | The model backend, as for `omega chat --backend`: `echo`, `gateway` or a vendor |
| `OMEGA_SOCIETY_VERIFY_UNCONFINED` | unset | Do not set it for the bot or on any server deployment: `1` lets a team's execution check run the `bash` (and on macOS `python`) answers team members write, with no approval and with network ([Background tasks](../chat/background-tasks.md#options)). Under `omega gateway`, chat's startup notice for it is only a system message of the bot's chat run, which the bot neither sends to you nor prints |

**Who is answered: `--allow`, `TELEGRAM_ALLOWED_USERS` and `--allow-all`.** Every `--allow`, comma lists inside one, and `TELEGRAM_ALLOWED_USERS` are merged, and the bot answers every id in the merged set. `--allow-all` exits 1 before the bot contacts Telegram. Find your id by starting the bot with any id and messaging it: the console prints the ignored id.

**Several users.** Each allowed user gets their own conversation in a DM and in each group. With two or more ids, each user also gets their own directory, `gateway/<workspace digest>/telegram-user-<id>-<digest>/` under the Omega home (`$OMEGA_HOME`, `~/.omega` by default), created 0700, outside the working directory, holding that user's chat sessions, saved memory and society brain, and their own memory project, `<project>-telegram-user-<id>`. `<project>` is `--project` or `--workspace-id`, else the directory name. If the Omega home is inside the working directory, as when you start the bot from your home directory with `OMEGA_HOME` unset, the bot exits 1 and asks you to set `OMEGA_HOME` elsewhere. With two or more users the bot exits 1 if you pass `--session`, `--session-store`, `--memory-store`, `--brain-dir` or `--solo`. So one user's conversations, saved facts and learned insights are not found from another user's chat. The bot does not run messages that start with `/`, including `/start`; the bot answers `Slash commands are turned off on this bot because it answers more than one user. Send your request as a plain message.` This separates what each user's agent recalls, not what its tools can read: the users share the working directory's files, the tools run as your account, and a user's saved facts are recalled in that user's group turns too. Name only users who trust each other ([details](../help/known-issues.md#per-sender-telegram-sessions-separate-recall-not-file-access)).

Going from one allowed id to two or more starts new conversations and memory for every user, your DM included. Your earlier records stay in `.omega/` and return with one id. With exactly one id, the session store, memory store and project are the same as before.

<!-- verified-by: examples/docs/deploy/gateway-bot/bot.test.ts -->
```bash
omega gateway --platform telegram --allow <your user id> --allow <their user id> --backend gateway
```

**Where it connects: `TELEGRAM_BOT_TOKEN` and `--platform`.** A missing token exits 1 with `✗ set TELEGRAM_BOT_TOKEN`. A token Telegram rejects exits 1 with `✗ couldn't connect`, before any polling. Any platform other than `telegram` exits 1. The bot does not read the token files that the `omega gateway connect` subcommand writes: those configure a managed gateway server, not this bot.

**The model: `--backend`.** It takes the names `omega chat` takes. `gateway` needs `OMEGA_MODEL_BASE_URL` and reads `OMEGA_MODEL` and `OMEGA_MODEL_API_KEY`. A vendor name reads the credential that `omega login` saved, or the vendor's key variable. `echo` answers without a model, which is useful to test the wiring.

<details><summary>Source</summary>

`packages/cli/src/gateway/gateway-config.ts:34-60`, and the `--allow-all`, `--session`, store-flag and Omega-home checks at `packages/cli/src/gateway/gateway-command.ts:55-60`, `packages/cli/src/gateway/gateway-command.ts:61-66` and `packages/cli/src/gateway/gateway-command.ts:78-83`. Several users: each user's project, stores and the slash refusal at `packages/cli/src/gateway/gateway-command.ts:128-131` and `packages/cli/src/gateway/gateway-command.ts:140`, the args per user at `packages/cli/src/gateway/gateway-turn-policy.ts:67-82`, the project and directory names at `packages/cli/src/gateway/gateway-turn-policy.ts:92-107`, the refusal text at `packages/cli/src/gateway/gateway-turn-policy.ts:147-148` and `packages/cli/src/gateway/gateway-sessions.ts:206-208`, the default project at `packages/cli/src/chat/agent-runtime.ts:1047-1063`. Separate group conversations kept across a restart are asserted in `examples/docs/deploy/gateway-bot/bot.test.ts`; the refused slash command is asserted in `examples/cookbook/64-telegram-dm-bot/index.test.mjs:83-85`, and memory kept in each user's own directory in `examples/cookbook/64-telegram-dm-bot/index.test.mjs:107-116`. The failed connection: `packages/cli/src/gateway/gateway-command.ts:172-177`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Every allowed user's turns run in one working directory, one at a time; files are shared.
> - A resumed conversation keeps growing across restarts; pass `--new-session` when you want the model to start over.
> - The bot answers only the Telegram user id you allow. [Details](../help/known-issues.md#some-open-source-servers-listen-over-plain-http)
> - Telegram only. For Slack or WhatsApp, use the gateway library in your own server: [Put an agent in Slack or WhatsApp](../how-to/deploy/put-an-agent-in-slack-or-whatsapp.md).

## If something goes wrong

- [Channels and gateway](../help/troubleshooting/channels-and-gateway.md): the bot is live but does not answer, or refuses to start.

## Related

<!-- cards -->
- [Run a Telegram bot](../how-to/deploy/run-a-telegram-bot.md): the first run, including finding your user id.
- [Gateway](../integrations/channels/gateway.md): the runner, adapters and pairing gate behind the bot.
- [Cookbook 64](../../../examples/cookbook/64-telegram-dm-bot/README.md): the bot driven from a test.
- [CLI reference: `omega gateway`](../reference/cli.md#omega-gateway): the full help text.
<!-- /cards -->
