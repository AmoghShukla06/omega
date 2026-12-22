---
"@omega/memory": patch
---

Fixed: a read log entry, a cached vector and a line of the managed memory service's log are no longer written to, or created in, another directory when the directory of the log is swapped for that one during the write. An event log's vector cache now belongs to the directory the log was opened in: its first vector, every later one, the rewrite that keeps the file small and the read of the file are refused in any other directory, and recall goes on from memory. On Linux the check, the open and the write go through one handle on the directory; elsewhere the opened file is checked before a byte is written, but a swap inside the rename that ends a rewrite is found and refused only after it happened. The rewrite of a read log during an erase is refused in any directory but the one the store opened.
