---
"@omega/cli": patch
---

Fixed: the full-screen chat now shows what is wrong with your chat config files at startup, as `omega chat --no-tui` does: a file that is not valid JSON, or a project setting that yours replaces. It shows the first three warnings, and `omega doctor` lists them all. `omega doctor` and `/debug-config` now read the files the way the chat does.
