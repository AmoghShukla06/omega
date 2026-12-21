---
"@omega/cli": minor
---

Added: a chat turn that changes a file now records the shell commands it ran after its last file edit, each with its exit code, taken from the turn's own tool log rather than from the answer. The `--json` turn record carries it as `commandsAfterLastEdit` (the last edit's tool and path, then up to the last 10 commands with `exitCode`, `timedOut` or `notRun`), and a one-shot run prints one line such as `Commands run after the last file edit: none`. A reader can now see at once when the checks an answer cites ran before its final change. Edits count only through the file tools; a shell command can itself change files, so the list says what ran, not that the change was checked.
