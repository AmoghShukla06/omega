---
"@omega/cli": patch
"@omega/gateway": minor
---

Fixed: `omega gateway` exits on SIGTERM and Ctrl-C when a message is being answered. Before, it printed `omega gateway — stopped.` but stayed alive for up to the turn deadline (10 minutes by default), and an idle bot stayed up to 30 seconds, until Telegram ended the open poll. Now the message being answered gets up to 5 seconds to finish and its reply is confirmed to Telegram, so the next start does not answer it again. A message left without a reply gets no error text, is counted in a `✗ messages left without a reply` line, and is not confirmed, so Telegram sends it again at the next start. A second signal cancels the message being answered and then ends the bot, without waiting out the 5 seconds. A clean stop still exits 0.

`TelegramPoller.stop()` closes the open `getUpdates` call and starts nothing new. With a poller that has `concurrentDispatch: true`, `stop(graceMs)` also waits that long for started deliveries, confirms the settled messages to Telegram and closes the calls still open. It resolves with how many deliveries had not settled.

Upgrade: `stop()` now returns a promise. Code that calls it still compiles. Code that implements `TelegramPoller` itself with `stop(): void` does not: return a promise of how many deliveries had not settled, or `Promise.resolve(0)`.
