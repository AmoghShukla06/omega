---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a delegated worker's final answer could be lost when the Omega server answered slowly. `omega delegated-work mailbox-run` sent worker events one at a time and stopped 100 ms after the worker ended, so anything still waiting was dropped while the run was reported as handled. It now sends everything it received before it finishes, for up to 60 seconds. If the server is still not answering by then, the command names the events it could not deliver, lists them as `workerEventsUndelivered` in `--json`, and exits with code 1. A server that accepts a connection and never answers no longer keeps the command from ending.

Upgrade: nothing to change. A script that treats exit code 0 as "delivered" can now rely on it; on exit code 1 with `workerEventsUndelivered`, the worker itself may have finished, so read its record before you run it again.
