---
"@omega/gateway": minor
"@omega/cli": patch
---

Added: `createFsGatewayDedupeStore` and the `dedupeStore` option of `createGatewayRunner` keep a bounded record of the messages a gateway ran, scoped per bot, that survives restarts and is shared by overlapping processes. The local `omega gateway` command uses it, so a message Telegram sends again after a restart, or to a second copy of the bot, is skipped instead of run twice, and the console says so. A message is recorded as its turn starts: one still waiting when the bot stops runs after the restart. With one copy of the bot running, a stop (Ctrl-C or SIGTERM) forgets the record of a message it leaves without a confirmed reply, so Telegram sends it again and it runs. If that reply had arrived after all, the sender gets a second answer: that is rare, and better than none. A kill or a crash cannot do that: the message being answered is then lost. If the record cannot be locked or written, the runner reports an `error` event and runs the message.

Upgrade: nothing to change. `dedupeStore`, `queuesTurns` and `onStart` are optional, and a runner without a `dedupeStore` dedupes in memory as before. A brain that keeps its own queue can set `queuesTurns: true` and call `onStart` as each turn starts. `GatewayRunner.release` and `GatewayDedupeStore.release` are optional too. If `omega gateway` is killed while it answers a message, send that message again.
