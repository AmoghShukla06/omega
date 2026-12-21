---
"@omega/cli": minor
"@omega/core": minor
"@omega/gateway": minor
"@omega/agent-server": minor
"@omega/memory": patch
---

Fixed: everyday problems in the `omega chat` TUI, the editor integrations and sandboxes on Windows, WSL and Podman.

- Command output on a Windows console with a CP437, CP850 or Windows-1252 code page is no longer garbled: output is read as UTF-8 and only bytes that are not UTF-8 use the console page. `outputEncoding` sets it per command or policy.
- `omega gateway` shows Telegram poll errors and reconnects, and retries startup network failures with the cause visible.
- On Windows, MCP sign-in tokens and secrets are saved with the current user's DPAPI, `omega doctor` checks for Git and a bash-capable shell, and atomic saves retry briefly when an antivirus or indexer holds the file.
- In WSL, recursive searches outside the workspace skip `/mnt/<drive>` mounts with one warning, and a stuck mounted read can be cancelled.
- Connecting to a remote workspace names the failure (sign-in, missing or incompatible server, unreachable host or TLS) and the next step.
- Slow sandbox or service startup reports its readiness stage with elapsed and remaining time.
- Listing and searching saved chats reads a derived index instead of every session file; `/history --all` still searches every project.
- Piped stdin is bounded (32 MB by default, `OMEGA_MAX_STDIN_BYTES`), and a very long streamed answer no longer slows the TUI down.
- Long tool output is saved, redacted, and readable in the Ctrl-T pager, which now wraps long lines (`w` toggles no-wrap); saved output is erased with its session.
- A repeated message id no longer shows a second copy, settled reasoning stays readable in the pager, `/copy` cannot freeze on Linux X11, and `--model=<id>` and `--backend=<id>` are honoured.
- `omega acp` keeps editor sessions so a reloaded editor can list and resume them; secrets typed into a prompt are masked before a session is stored.

Added: Podman support. Omega uses Docker when it is installed and Podman otherwise (`OMEGA_CONTAINER_RUNTIME=auto|docker|podman`), with the shared SELinux relabel on enforcing hosts. Orchestration scripts still run as nobody (65534) under Podman.

Added: `/focus on|off|status` (with `--fullscreen`), `/effort off`, `/task <id> shell|open`, `@selection` from the connected editor, `v` to review every parked file edit at once, opening `file:line` answer links in the editor, host CPU, memory and disk use in the process panel, and `/model auto` escalation to a stronger model after a failed turn.

Added: with `OMEGA_IDE_DIFF_REVIEW=1`, VS Code shows terminal edit approvals as diffs and its Apply or Reject answers the card. Only a loopback bridge in a trusted workspace, with a private descriptor file, can answer, and a remote bridge host must also be set in `OMEGA_IDE_HOST`.

<!-- api-compatible: @omega/core#SandboxOutputCapture.constructor - the new encoding parameter is optional; existing calls keep UTF-8 decoding -->
