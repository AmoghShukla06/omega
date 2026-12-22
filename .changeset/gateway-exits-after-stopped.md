---
"@omega/cli": patch
"@omega/core": patch
"@omega/gateway": patch
---

Fixed: `omega gateway` always exits within 10 seconds of SIGTERM or Ctrl-C. A session still waiting for an MCP server that never answers kept the process alive for up to 30 seconds after `omega gateway — stopped.`, and an MCP server that ignores SIGTERM kept it alive for good. The bot now exits in both cases, and ends such a server if it started it directly; one behind a wrapper such as `sh -c` can stay. A stop no longer waits 2 seconds for replies when none is on its way. A second signal now cancels the running message first, so a command its tools started does not outlive the bot and the message runs again at the next start. It waits up to 4 seconds for the bot's MCP servers to exit. A lock left behind on the record of messages delays a stop by 1 second, not 5.

When the client of an MCP server started over stdio is closed, the server's input now ends before it gets SIGTERM, so it can save. If it still runs 4 seconds later, and the program does too, it is killed. On Windows it is ended at once, as before.

`TelegramPoller.stop(graceMs)` without `concurrentDispatch` no longer cuts off the reply being sent. The grace has no effect there.

Upgrade: nothing to change.
