# Pair users with a bot
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/pair-users-with-a-bot.ts applies-to=sdk,cli -->

Let anyone message your bot, but run the agent only for people you approve: a stranger gets a one-time code, and you approve it from a terminal.

## When to use

- **Anyone may message the bot,** but only approved people may use the agent ([steps](#steps)).
- **You approve people from a terminal** with a one-time code ([Approve the code from a terminal](#approve-the-code-from-a-terminal)).
- **A paired person runs as an account you name** ([Run the agent as the paired account](#run-the-agent-as-the-paired-account)).

## When not to use

- **You know everyone's id up front.** An allowlist is simpler ([Run a Telegram bot](run-a-telegram-bot.md)).
- **Users sign in to your own app** ([Protect an agent endpoint](protect-an-agent-endpoint.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md). On this page `omega` is `node packages/cli/dist/index.js`.
- A Telegram bot token from @BotFather: [Run a Telegram bot](run-a-telegram-bot.md) creates one.
- [Pairing codes instead of an allowlist](../../integrations/channels/gateway.md#pairing-codes-instead-of-an-allowlist) explains the gate, and [`PairingGateOptions`](../../integrations/channels/gateway.md#pairinggateoptions) lists its options.

## Steps

<!-- steps -->
### Run the agent as the paired account

<!-- include: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.ts#L3-L27 -->
```ts
import { agent, runAgent } from "@omega/core";
import {
  createFsIdentityStore,
  createFsPairingStore,
  createGatewayRunner,
  createPairingGate,
  createTelegramPoller,
  type GatewayBrain
} from "@omega/gateway";

// Step 1: the brain runs the agent as the account the user is paired with.
const concierge = agent({
  name: "Concierge",
  instructions: "Answer questions about the user's plan in one sentence.",
  model: "openai:gpt-4o-mini"
});

export const brain: GatewayBrain = {
  async runTurn({ sessionKey, text, accountId = "unpaired" }) {
    const result = await runAgent(concierge, text, {
      run: { sessionId: sessionKey, userId: accountId } // (1)
    });
    return String(result.content);
  }
};
```

<!-- annotations -->
1. `accountId` is the account you linked the sender to, and the run uses it as its `userId`.

### Answer strangers with a code

<!-- include: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.ts#L29-L38 -->
```ts
// Step 2: a gate that answers strangers with a one-time code.
export function pairingGate() {
  return createPairingGate({
    identity: createFsIdentityStore(), // (1)
    pairing: createFsPairingStore(),
    allowPlatforms: [], // (2)
    challengeMessage: (code) =>
      `To use this bot, send the owner this code: ${code}. It expires in 15 minutes.` // (3)
  });
}
```

<!-- annotations -->
1. The file stores keep pending codes and links under `$OMEGA_HOME`, else `~/.omega`. They read the files on every call, so an approval made by another process counts from the sender's next message.
2. A platform in `allowPlatforms` skips pairing and runs with no account. The default is an empty list, so every platform, `echo` included, pairs.
3. What a stranger gets instead of an answer. A code is six characters long and expires after 15 minutes.

### Start the bot

<!-- include: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.ts#L40-L47 -->
```ts
// Step 3: run the bot with the gate in place of an allowlist.
export async function main(botToken = process.env.TELEGRAM_BOT_TOKEN ?? "") {
  const runner = createGatewayRunner({ brain, gate: pairingGate() }); // (1)
  const poller = createTelegramPoller({ botToken, runner }); // (2)
  if (!(await poller.start())) throw new Error("Telegram refused the bot token.");
  console.log("The pairing bot is polling Telegram.");
  return poller;
}
```

<!-- annotations -->
1. `gate` takes the place of `authorize`: a linked sender runs the agent, and anyone else gets a code.
2. Long polling needs no public URL. The same gate works behind a webhook registry.

### Approve the code from a terminal

The stranger passes you the code. Approve it with the same `OMEGA_HOME` the bot runs with, and name the account:

<!-- verified-by: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.test.ts -->
```bash
omega gateway approve <code> --account acct-ana
```

Without `--account`, the account is `owner`. `omega gateway status` shows users as `name (platform-user-id)`; use that ID with `unpair`.

### Revoke a user's access

When a linked user should no longer reach the bot, revoke the link from the same `OMEGA_HOME`:

<!-- verified-by: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.test.ts -->
```bash
omega gateway unpair telegram <platform-user-id>
```

The command prints `revoked` and exits 0 when it removes a link. If no link exists for that platform and user ID, it prints `not found` and exits 1. The user's next message must go through pairing again.
<!-- /steps -->

<details><summary>Source</summary>

The runner passes the gate's account to the brain as `accountId`: `packages/gateway/src/runner.ts:122-127`, `packages/gateway/src/runner.ts:162-176`. The gate and its default `allowPlatforms`: `packages/gateway/src/gate.ts:75-108`. The file stores, the gateway home and the shared salt: `packages/gateway/src/fs-stores.ts:23-26`, `packages/gateway/src/fs-stores.ts:94-103`, `packages/gateway/src/fs-stores.ts:154-185`. The code's alphabet and length: `packages/gateway/src/pairing.ts:41-52`; its 15-minute lifetime: `packages/gateway/src/pairing.ts:104`. The CLI's `approve` and its default account: `packages/cli/src/gateway/gateway-manage.ts:157-177`, `packages/cli/src/gateway/gateway-manage.ts:34`.

</details>

## Check that it works

The check runs the bot against a stand-in Telegram Bot API in a new gateway home. A stranger writes, the check approves the code with the real CLI in another process, and the stranger writes again. The one answer is a recorded OpenAI response, so no token, no key and no network are needed. The code is random, so it prints as `<code>`:

<!-- verified-by: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/pair-users-with-a-bot-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/pair-users-with-a-bot-check.ts timeout=60 -->
```text
ana (777) -> hi, what plan am I on?
bot -> To use this bot, send the owner this code: <code>. It expires in 15 minutes.
$ omega gateway approve <code> --account acct-ana
  ✓ linked telegram user ana (777) → account acct-ana. They can message the bot now.
ana (777) -> what plan am I on?
bot -> You are on the Team plan: 5 seats, renews on 1 October.
```

The first message did not reach the model: the code went back through Telegram instead. The test also checks that the gateway home keeps a salted hash of the code but not the code itself, that a code works once, and that a second message from a stranger gets the same code back.

## Variations

<!-- tabs -->
<!-- tab: Remove a user -->
Use the CLI when revoking access from a terminal:

<!-- verified-by: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.test.ts -->
```bash
omega gateway unpair telegram <platform-user-id>
```

For programmatic revocation, remove the link from any process that shares the gateway home:

<!-- include: examples/docs/how-to/deploy/hd/pair-users-with-a-bot.ts#L49-L52 -->
```ts
// Variation: remove a user's access.
export function unpair(platform: string, platformUserId: string) {
  return createFsIdentityStore().unlink(platform, platformUserId); // (1)
}
```

<!-- annotations -->
1. `unlink` returns whether a link existed. The user's next message gets a new code, and the agent does not run.
<!-- /tabs -->

<details><summary>Source</summary>

`unlink`: `packages/gateway/src/identity-store.ts:100-107`. The `unpair` subcommand of `omega gateway`: `packages/cli/src/gateway/gateway-manage.ts:30` and `packages/cli/src/gateway/gateway-manage.ts:143-154`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A stranger's repeat messages get the same code back, up to `maxChallenges` (3 by default), then no reply before the code expires. The gate keeps those codes in memory, dropping expired ones and keeping at most 10,000 senders, so after a restart, or for a sender it has dropped, the next message issues a new code that replaces the old one.
> - A linked user is served in any chat the bot is in, including groups.

<details><summary>Source</summary>

A new code replaces the sender's previous one: `packages/gateway/src/pairing.ts:126-130`. The gate repeats a live code and goes silent after `maxChallenges`: `packages/gateway/src/gate.ts:96-106`. The gate resolves the link by platform and user, whatever the chat: `packages/gateway/src/gate.ts:91-95`. The gate's memory of codes drops expired ones and keeps at most 10,000 senders: `packages/gateway/src/gate-memory.ts:20-57`.

</details>

## If something goes wrong

- **`✗ unknown code — check it and try again.`, exit status 1.** The code was used already, the stranger wrote again and got a new one, or the command read another gateway home: run it with the bot's `OMEGA_HOME`.
- **`✗ that code has expired — ask the user to message again for a fresh one.`** More than 15 minutes passed since the code was issued.
- **A linked user still gets a code.** The bot and the CLI use different gateway homes, or the link was removed.
- [Channels and the gateway](../../help/troubleshooting/channels-and-gateway.md) lists other gateway errors.

## Related

<!-- cards -->
- [Messaging gateway](../../integrations/channels/gateway.md#pairing-codes-instead-of-an-allowlist): the gate, the stores, and the files under the gateway home.
- [Cookbook 65](../../../../examples/cookbook/65-pairing-gated-bot/README.md): a pairing-gated bot on a Telegram webhook, with metering per account.
- [Run a Telegram bot](run-a-telegram-bot.md): a bot for the people you name, with an allowlist.
- [Protect an agent endpoint](protect-an-agent-endpoint.md): the same idea for an HTTP endpoint, with bearer tokens.
<!-- /cards -->
