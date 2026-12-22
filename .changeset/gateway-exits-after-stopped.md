---
"@omega/cli": patch
"@omega/core": patch
"@omega/gateway": patch
---

Fixed: `omega gateway` always exits within 10 seconds of SIGTERM or Ctrl-C. A session still waiting for an MCP server that never answers kept the process alive for up to 30 seconds after `omega gateway — stopped.`, and an MCP server that ignores SIGTERM kept it alive for good. The bot now ends such servers and exits. A stop no longer waits 2 seconds for replies when none is on its way. A second signal now cancels the running message first, so a command its tools started does not outlive the bot.

An MCP server started over stdio that ignores SIGTERM is killed 1.5 seconds after its client is closed.

`TelegramPoller.stop(graceMs)` without `concurrentDispatch` no longer cuts off the reply being sent. The grace has no effect there.

Upgrade: nothing to change.
