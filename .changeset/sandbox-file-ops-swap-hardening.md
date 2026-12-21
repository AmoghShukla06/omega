---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: sandbox file operations now act only on the file they checked. Reads, writes, copies, moves and deletes refuse a path that is swapped for a link out of the workspace after the check, and they never write through a link or block on a FIFO. The same applies to artifact collection, the verification copy, folder loading, the trace file, the society brain file, background worktree cleanup, and the macOS read allowances for git-tracked files under a protected folder.
