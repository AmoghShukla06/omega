---
"@omega/cli": patch
---

Fixed: two chats open on one project no longer delete each other's scheduled tasks. Each window kept its own copy of `.omega/scheduled-tasks.json` and wrote all of it back, so the last one to save won. Every change now reads the file, changes it and writes it under a lock, and `/schedule list` shows the tasks of every window. Between full-screen windows a due task fires once: in the one that created it, or in another if that window has not fired it within 5 seconds. A task left by a closed chat therefore first runs about 5 seconds late in the next one. In line mode `/schedule` also says when the file could not be written, instead of reporting a task it did not save.
