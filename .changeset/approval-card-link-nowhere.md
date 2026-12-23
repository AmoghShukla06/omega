---
"@omega/cli": patch
---

Fixed: `/undo` and `/redo` now write only where the file really lies inside the workspace, in every mode, and never in `.git`. The approval card for a write to a link that leads nowhere no longer treats the file as inside the workspace, so it no longer starts on "once".
