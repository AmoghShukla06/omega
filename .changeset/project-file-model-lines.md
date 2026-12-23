---
"@omega/cli": patch
---

Added: a chat says when a project's `models.json` decides which model runs. `omega chat --json` without `--model` writes one line to stderr before the first request when the project's `models.json` chose the model, and names both; stdout and the exit code stay the same. The full-screen chat says at its start when `compaction.fastModel` there has the chat's summaries written by another model, once per chat unless the value changes.
