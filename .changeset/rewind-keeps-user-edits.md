---
"@omega/cli": patch
---

Fixed: `/rewind --files` and `/rewind --both` no longer revert your own edits after the agent ran a shell command or an MCP tool whose written paths are unknown. The restore now changes only files the agent's tools named. Every other file that changed since the checkpoint stays as it is and is listed as "Not restored by default", in the confirmation as well as in the receipt. Add `--include-unscoped` to restore those files too, as before. The same holds when the only files the agent wrote are ones no checkpoint can hold, such as a file outside the workspace or one that was untracked before the session.

A second restore with nothing left to change now says so and keeps the `/redo` backup of the first one. In the full-screen chat, `/rewind` with `--yes` or `--include-unscoped` now waits for a running turn, like every other form that changes the session.
