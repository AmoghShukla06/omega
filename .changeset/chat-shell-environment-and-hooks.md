---
"@omega/cli": minor
---

Added: chat shell commands can use your project's environment, and hooks cover more events.

- `setup.shellEnvironment` in the chat config runs shell commands in a virtualenv, a conda environment or with a bash environment file. It applies in trusted folders only.
- `/secret <ENV_VAR>` in the full-screen chat, or a list of names in `OMEGA_CHAT_SECRET_ENV`, passes single secrets to shell commands without your whole environment. Their values are masked in the output.
- `sandbox.protectIgnoredPaths` in the chat config refuses writes to paths that Git ignores. A project can turn it on but not off.
- Lifecycle hooks can run on `SessionStart`, `UserPromptSubmit`, `FileChanged` and `PostToolUseFailure`, and `Notification` hooks now also run in line mode.
- Background shell jobs keep running between turns and are stopped when the chat exits.
