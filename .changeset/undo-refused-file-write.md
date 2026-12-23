---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `/undo` leaves a file alone when `file_write` was refused or failed without changing it, for example `.env`, a file outside the workspace or one that could not be read. The full-screen chat deleted such a file, and in line mode the entry blocked every later `/undo`. A write that failed after it changed the file can still be undone. When `file_write` replaces a file whose earlier content could not be read, `/undo` says so and no longer deletes the file. `file_write` with `mode: "append"` refuses a file that is not UTF-8 text, or that it could not read first, and leaves it unchanged.
