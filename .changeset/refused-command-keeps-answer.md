---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a one-shot `omega chat "<prompt>"` keeps its answer when the only command it tried was refused by the sandbox before it started, for example one that names a protected file. Before, the answer was taken back and replaced by the model's reply to a reminder to run the tests.

Fixed: in `@omega/core`, `verifyGate` and `verifyBeforeFinish` no longer count a `shell` or `terminal_exec` call as a change when the sandbox refused the command before starting it. A command that ran, a change made earlier in the run, and a refused call under `toolRetry` still count.

Added: the `model.retracted` event of `omega chat --json --events` carries a `reason`, such as `verify_before_finish`.

Upgrade: nothing to change. A host that read a reminder after a refused command as part of the run will see one model turn fewer.
