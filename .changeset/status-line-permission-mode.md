---
"@omega/cli": patch
---
Fixed: the status line of the full-screen chat now shows `plan (read-only)` or `auto-edit` while that permission mode is on. Only full access was shown before, so a session started with a read-only profile looked like any other, and nothing stayed on screen after Shift+Tab left it. `/workflow` and `/route` also describe each route in plain words now.
