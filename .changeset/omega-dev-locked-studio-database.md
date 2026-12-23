---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: when another process holds the Studio database of a project, `omega dev` and `omega serve` now say so in plain words: that another Omega process has it open, what to do, and which file it is. Before, they ended with only "database is locked". While they wait for the file they no longer keep one processor core busy, and the open gives up after at most about twice its wait of 5 seconds, not three times.

A write to the Studio database that fails because the disk is full or has an error now always reports that error, not the error of the rollback after it.
