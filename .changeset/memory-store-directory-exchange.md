---
"@omega/memory": patch
---

Fixed: a file memory store or event log no longer replaces or reads a file in another directory when its own directory is swapped for that one while it is working. A write now names both the temporary file and the target through one handle on the store's directory, and every read checks that the directory is still the one the store opened.

If a store's directory is moved or replaced while a process has the store open, reads are now refused until the store or event log is opened again; before, only writes were. The same holds when the directory is removed and another one, such as a restored backup, is put at its path. An event log can now be opened again in that case without restarting the process, and the message of a refused read or write says that the directory was replaced and what to do. On macOS, on Windows and on a Linux host without `/proc/self/fd`, a swap in the middle of a rename can still replace the file in the other directory, and the write then fails instead of reporting success.
