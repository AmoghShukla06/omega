---
"@omega/cli": minor
---

Added: `/manage` opens one place in the full-screen chat for agents, skills, memory, schedules and sessions.

- `/build <brief>` drafts agent and workflow files, and `/agent new <description>` drafts an agent for `.omega/agents`. Both show the draft and write only after you confirm.
- The status bar shows the workspace folder and the Git branch when there is room. When your account has a monthly spending limit, the header and the status report show what is left of it.
- Switching to a model with a smaller context window compacts the conversation first, so the next message fits.
- `/keymap set newline <key>` and `/keymap set submit <key>` change the keys for a new line and for sending.
- `OMEGA_TUI_BIDI=on` shows right-to-left text in reading order in terminals that do not do it themselves.
