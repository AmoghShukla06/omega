---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: after a failed `omega chat` turn, the next request tells the model what had already run: the last tool results with their exit codes and the end of their output, and any objection from the independent check that no later check settled. Memory and review notes written by `OmegaRuntime` record a command that exited non-zero as `exit <code>`; they said `ok`.

Upgrade: no code change is needed. A consumer that parses the `Tools: <name>:<outcome>` note of an embodiment turn now also sees `exit <code>` beside `ok` and `fail`.
