---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: sandbox file operations now act only on the file they checked. Reads, writes, copies, moves and deletes refuse a path that is swapped after the check for a link out of the workspace, or onto a forbidden or read-only path inside it, and they never write through a link or block on a FIFO. The same applies to container workspace seeding, artifact collection, the verification copy, folder loading, the trace file, the society brain file, background worktree cleanup, and the macOS read allowances for git-tracked files under a protected folder.
