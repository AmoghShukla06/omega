---
"@omega/gateway": minor
"@omega/cli": patch
---

Added: `createFsGatewayDedupeStore` and the `dedupeStore` option of `createGatewayRunner` keep a bounded record of the messages a gateway ran, scoped per bot, that survives restarts and is shared by overlapping processes. The local `omega gateway` command uses it, so a message Telegram sends again after a restart, or to a second copy of the bot, is skipped instead of run twice, and the console says so. A message is recorded as its turn starts: one still waiting when the bot stops runs after the restart, and one whose turn the stop cut off does not run again. If the record cannot be read, written or locked, the runner reports an `error` event and runs the message.

Upgrade: nothing to change. `dedupeStore`, `queuesTurns` and `onStart` are optional, and a runner without a `dedupeStore` dedupes in memory as before. A brain that keeps its own queue can set `queuesTurns: true` and call `onStart` as each turn starts. If a stop cuts off a turn of `omega gateway`, send that message again.
