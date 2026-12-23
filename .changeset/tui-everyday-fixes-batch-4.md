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
- `startService` accepts an `onProgress` callback that receives each startup stage of a sandbox service with its elapsed and remaining time.
- Listing and searching saved chats reads a derived index instead of every session file; `/history --all` still searches every project.
- Piped stdin is bounded (32 MB by default, `OMEGA_MAX_STDIN_BYTES`). When a piped line of `omega chat` is over the limit, the chat stops there, says so and exits with code 2.
- A very long streamed answer no longer slows the TUI down.
- Tools of an MCP server that joins after the chat has opened wait behind `tool_search` like those of the other servers, instead of going out with every request.
- Long tool output is saved with its session and readable in the Ctrl-T pager, which now wraps long lines (`w` toggles no-wrap). Secrets in it are masked, including keys saved with `omega providers add`, and the middle of a very long output is left out. It is erased with its session; a session store that holds a link in place of its tool-output folder is refused.
- Settled reasoning stays readable in the pager, `/copy` cannot freeze on Linux X11, and `--model=<id>` and `--backend=<id>` are honoured.
- `omega acp` keeps editor sessions so a reloaded editor can list and resume them; text in the shape of a key, and the keys in your environment and connect store, are masked before a session is stored.

Added: Podman support for container sandboxes. They use Docker when it is installed and Podman otherwise (`OMEGA_CONTAINER_RUNTIME=auto|docker|podman`), with the shared SELinux relabel on enforcing hosts. Orchestration scripts still need Docker or bubblewrap: with Podman they are refused with a message that says so. The Docker isolation check in `omega chat`, the `omega society run` verifier and the network check in `omega init` still look for Docker only. A container sandbox pointed at its own Docker engine (`OMEGA_CONTAINER_SANDBOX_DOCKER_HOST` or `OMEGA_CONTAINER_SANDBOX_DOCKER_CONTEXT`) stops with an error where only Podman is installed. Podman is refused when the home folder it reads its settings and images from is inside the workspace. A `docker` command that starts Podman, such as the one in the `podman-docker` package, is treated as Podman; one that does not say what it is follows the same refusals (`usableContainerRuntime` in `@omega/core` gives the answer). The variables Podman reads, such as `CONTAINER_HOST`, cannot be passed as sensitive variables, as `DOCKER_HOST` already could not.

Added: `/focus on|off|status` (with `--fullscreen`), `/effort off`, `/task <id> shell|open`, `@selection` from the connected editor, `v` to review every parked file edit at once, opening `file:line` answer links in the editor, host CPU, memory and disk use in the process panel, and `/model auto` escalation to a stronger model after a failed turn.

Added: with `OMEGA_IDE_DIFF_REVIEW=1`, VS Code shows terminal edit approvals as diffs and its Apply or Reject answers the card. Only a loopback bridge in a trusted workspace, with a private descriptor file, can answer, and a remote bridge host must also be set in `OMEGA_IDE_HOST`.

Upgrade: nothing to change where Docker is installed. A host that has only Podman now runs container sandboxes with it; set `OMEGA_CONTAINER_RUNTIME=docker` to refuse them there as before.

<!-- api-compatible: @omega/core#SandboxOutputCapture.constructor - the new encoding parameter is optional; existing calls keep UTF-8 decoding -->
