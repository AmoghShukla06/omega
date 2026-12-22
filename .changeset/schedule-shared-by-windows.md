---
"@omega/cli": patch
---

Fixed: two chats open on one project no longer delete each other's scheduled tasks. Each window kept its own copy of `.omega/scheduled-tasks.json` and wrote all of it back, so the last one to save won. Every change now reads the file, changes it and writes it under a lock, and `/schedule list` shows the tasks of every window. A due task fires in one window only: the one that created it, or another one if that window has not fired it within 5 seconds. In line mode `/schedule` also says when the file could not be written, instead of reporting a task it did not save.
