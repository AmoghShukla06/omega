---
"@omega/gateway": minor
"@omega/cli": patch
---

Added: `createFsGatewayDedupeStore` keeps an atomic, bounded record of the inbound message ids a gateway accepted, scoped per bot, that survives restarts and is shared by overlapping processes. The local `omega gateway` command uses it, so a message Telegram sends again after a restart, or to a second copy of the bot, is skipped (the console says so) instead of run twice. A message whose turn a stop or crash cut off is not run again. If the record cannot be read, written or locked, the runner reports an `error` event and dedupes in memory, so no message is dropped.
