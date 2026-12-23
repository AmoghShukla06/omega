---
"@omega/core": minor
---

Added: `OMEGA_SHELL` chooses the shell that runs an agent's command lines: the `shell` tool, a shell line in `terminal_exec`, background shell jobs, and `!` lines in `omega chat`. Set it to a bash or zsh, such as `OMEGA_SHELL=/bin/zsh`, and the tool descriptions name that shell to the model. Without it the lines run in bash, as before, and your login shell (`SHELL`) is not read. When the shell is not installed, the call that needs it fails with what to install or set, and the agent goes on. In a container only the shell's name is used. When zsh runs a command line, the sandbox line guard and the chat approval gate vouch only for lines zsh and bash read the same way (new `zshCommandLineDivergence`); any other zsh line is asked about before it runs, and a denied program named anywhere in it is refused.

Fixed: a shell, launcher or wrapper that a line starts under a Windows suffix or in another case (`bash.exe -c`, `BASH -c`, `strace.exe`, `NICE`) is checked like its plain name, by the denylist line guard and by `commandAllowlist`.

Upgrade: nothing to change. `BaselineBashToolOptions`, `CorePersonalToolOptions` and `ShellSessionToolOptions` gain an optional `shell`, and `terminalExecSpawnArgv` takes an optional shell executable (default `bash`).
