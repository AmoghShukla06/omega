---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a delegated worker's final answer could be lost when the Omega server answered slowly. `omega delegated-work mailbox-run` sent worker events one at a time and stopped 100 ms after the worker ended, so anything still waiting was dropped while the run was reported as handled. It now goes on sending after the worker has ended, for as long as the server keeps answering, and gives up only when nothing is confirmed for 60 seconds. While a command given with `--worker-control-answer-command` is answering a worker's question, that command's own timeout is added. When an event is not confirmed as delivered, because the server refused it, the connection failed or the server went silent, the command says so and exits with code 1; before, it exited with code 0. With `--watch` it now stops there, as after any failed run, and leaves the next delivery queued; before, it went on. `--continue-on-failure` keeps it going. The same goes for an answer that the command sends to a worker's question. `--json` counts these events in `workerEventsUndelivered`, and such answers in `workerAnswersUndelivered`, and lists them under `workerEventParseErrors`. After giving up, it also waits at most 60 seconds for each request that closes the run.

Upgrade: nothing to change, but a run whose events or answers the server refused now exits with code 1. The worker itself may have finished, and an event that was not confirmed may still have arrived, so read the worker's record before you run it again.
