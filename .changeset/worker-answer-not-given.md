---
"@omega/cli": patch
---

Fixed: `omega delegated-work mailbox-run` no longer reports success when a worker's question got no complete answer. That covers a `--worker-control-answer-command` that fails or runs out of time, and, with `--worker-control-poll-server` or `--worker-control-stream-server`, a server that fails or goes silent while the command waits for an answer or confirms that the worker has it. The command says so on stderr, notes it in the acknowledgement, counts it in `workerAnswersIncomplete` with `--json` and exits with code 1; before, it exited with code 0. The delivery is still acknowledged with what the worker did, so a worker pool does not run it again. When several things failed, stderr now names the one that came first. A summary given with `--ack-summary` now gets the same note as the usual one.
