---
"@omega/cli": patch
"@omega/core": patch
"@omega/gateway": minor
---

Fixed: `omega gateway` exits within 10 seconds of SIGTERM or Ctrl-C, or later when it is still working through a very large answer. A session still waiting for an MCP server that never answers kept the process alive for up to 30 seconds after `omega gateway — stopped.`, and an MCP server that ignores SIGTERM kept it alive for good. The bot now exits in both cases, and ends such a server if it started it directly; one behind a wrapper such as `sh -c` can stay. A stop no longer waits 2 seconds for replies when none is on its way. A second signal now cancels the running message first, so a command its tools started does not outlive the bot and the message runs again at the next start. It waits up to 4 seconds for the bot's MCP servers to exit; a third signal does not. A third signal while Telegram is still confirming the reply can make the bot answer that message twice. A process that a command started with `setsid` survives every signal. A lock left behind on the record of messages delays a stop by 1 second, not 5.

When the client of an MCP server started over stdio is closed, the server's input now ends before it gets SIGTERM, so it can save. If it still runs 4 seconds later, and the program does too, it is killed. On Windows it is ended at once, as before.

`TelegramPoller.stop(graceMs)` without `concurrentDispatch` no longer cuts off the reply being sent. The grace has no effect there. With `concurrentDispatch`, a poller of `createTelegramPoller` also has `abandon()`, for a process about to exit: before it returns, it closes every call and releases the messages whose reply was not delivered.

Upgrade: nothing to change.
