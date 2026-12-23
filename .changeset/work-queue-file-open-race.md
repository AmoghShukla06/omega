---
"@omega/core": patch
---

Fixed: a work queue opened on a file (`createWorkQueue({ filePath })`) while another process was adding to it could miss the event written between its first read and its first size check, and then queue a second item for a key that already had one. The queue now reads that event before it changes anything.
