---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: several processes can open a managed-sandbox SQLite file made by an early version at the same moment. The store adds the columns such a file lacks when it opens it. Before, two processes could both find a column missing and both add it, and the later one failed with "duplicate column name". Now a process looks again under the write lock before it adds a column. No rows were lost, and a restart worked. The SQLite stores of `omega bench` for repair runs and scheduled runs also no longer fail with "database is locked" when several processes create the same file together.

When a write to one of these stores, the process-kernel store or the society store fails because the disk is full or has an error, that error is now always the one thrown. SQLite can end the transaction itself in that case, and the error of the rollback that followed ("cannot rollback - no transaction is active") could hide it.

Upgrade: nothing needs changing. A file that already has the columns opens as before and takes no write lock.
