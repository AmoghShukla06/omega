---
"@omega/memory": patch
---

Fixed: a read log entry, a cached vector and a line of the managed memory service's log are no longer written to, or created in, another directory when the directory of the log is swapped for that one during the write. On Linux the check, the open and the write now go through one handle on the directory; elsewhere the opened file is checked before a byte is written. The rewrite of a read log during an erase is refused in any directory but the one the store opened.
