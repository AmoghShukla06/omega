---
"@omega/cli": patch
---

Fixed: `omega delegated-work mailbox-run` no longer reports success when a worker's question got no complete answer. That covers:

- a `--worker-control-answer-command`, or the command of a responder profile, that fails or runs out of time;
- a `--worker-control-answer-file` that cannot be read, a `--worker-control-answer-json` that is not valid, and a worker control file that cannot be written;
- with `--worker-control-poll-server` or `--worker-control-stream-server`, a server that fails or goes silent while the command waits for an answer or confirms that the worker has it.

The command reports each of these on stderr when it happens, with the delivery and the question, notes it in the acknowledgement and counts it in that delivery's `workerAnswersIncomplete` with `--json`. It goes on with the queue and exits with code 1 at the end; before, it exited with code 0. `omega delegated-work worker-pool` and `dispatch-run` do the same for the workers they run this way. The delivery is still acknowledged with what the worker did, so a worker pool does not run it again. With `--max-retries`, the pool still exits with 1 when only the retries of other deliveries succeed. When the worker of the unanswered question failed too, that delivery is run again, and the pool exits with 0 if the retry succeeds. An event or an answer that the mailbox refuses, and a server that goes silent, still stop the queue, unless `--continue-on-failure` is given. When the server refuses to record that the worker has its answer, `--watch` goes on, as before, and may then take that answer as a new task and start the worker for it.

Also fixed: when several things failed, stderr names the one that came first. A summary given with `--ack-summary` gets the same note as the usual one. An answer command with a time limit above about 24.8 days is no longer stopped at once. An answer command without a time limit (`--worker-control-answer-timeout-ms 0`) that is still running after a minute is reported on stderr, with the time when the claim on its delivery runs out: after that another worker may run the same work.

Upgrade: nothing to change for the work itself, which is all still done. The only change for a script is exit code 1 instead of 0 when a question got no complete answer, for example because the answer command failed. A worker pool's receipt then lists that worker as failed.
