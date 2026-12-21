---
"@omega/core": minor
---

Added: shell resolution for POSIX command tools with lazy per-call validation, host/sandbox executable handling, and Windows PATH extension support. When zsh runs a command line, the sandbox line guard and the chat approval gate vouch only for lines zsh and bash read the same way (new `zshCommandLineDivergence`); any other zsh line is asked about before it runs, and a denied program named anywhere in it is refused.

Changed: the `shell` tool now describes its line as a POSIX shell command line evaluated with `-lc` (or `-c`) instead of a bash line, and `terminal_exec` says a shell line runs through the selected shell. These descriptions are part of the tool list every agent sends to its model, so every agent's prompt changes.

Fixed: a shell, launcher or wrapper that a line starts under a Windows suffix or in another case (`bash.exe -c`, `BASH -c`, `strace.exe`, `NICE`) is checked like its plain name, by the denylist line guard and by `commandAllowlist`.

Upgrade: nothing to change. `BaselineBashToolOptions`, `CorePersonalToolOptions` and `ShellSessionToolOptions` gain an optional `shell`, and `terminalExecSpawnArgv` takes an optional shell executable (default `bash`).
