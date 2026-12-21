---
"@omega/cli": patch
---

Fixed: line and headless chat (`omega chat`, `omega chat --json "<prompt>"`) now retry a dropped model connection the way the TUI does. A custom provider, such as a local proxy set up in models.json, had no retry of its own: a connection the proxy closed before answering ("fetch failed") either ended a long turn or started the whole turn again from the prompt. Now that one model call is sent again after a growing wait (up to 6 times, about half a minute), and the turn goes on where it was. Every replay safeguard still applies. `--max-retries 0` or `OMEGA_MODEL_RETRY=off` turns this off.

Fixed: when a turn still fails, its `--json` record keeps what the turn did before the failure: `toolCalls`, `toolResults` and any partial answer text (`partialContent`). When the failed backend is a custom endpoint, the fix text now asks you to check that the endpoint is running, not your network connection.
