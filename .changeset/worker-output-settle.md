---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a delegated worker's final answer could be lost when the Omega server answered slowly. `omega delegated-work mailbox-run` sent worker events one at a time and stopped 100 ms after the worker ended, so anything still waiting was dropped while the run was reported as handled. It now sends everything it received before it finishes, for up to 60 seconds. If the server is still not answering by then, the command says how many events it could not deliver and exits with code 1; `--json` counts them in `workerEventsUndelivered` and lists them under `workerEventParseErrors`. If the server answers nothing at all, the command stops after a second limit of the same length and prints no JSON result; before, it did not end.

Upgrade: nothing to change. A script that treats exit code 0 as "delivered" can now rely on it; on exit code 1 with events not delivered, the worker itself may have finished, so read its record before you run it again.
