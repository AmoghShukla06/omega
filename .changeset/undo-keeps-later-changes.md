---
"@omega/cli": patch
---

Fixed: `/undo` and `/redo` leave a file alone when it changed after Omega wrote it, for example because you edited, deleted or created it, and say so. They wrote over that change before. `/undo --force` and `/redo --force` go ahead anyway, and first keep a copy of the file as it is now in `.omega/undo-copies`. A formatter that runs as a hook on the write does not count as such a change, except where the chat has only a text diff of the old content. A `file_write` that was refused no longer clears `/redo`.
