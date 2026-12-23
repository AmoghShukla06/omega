---
"@omega/core": patch
"@omega/memory": patch
"@omega/studio": patch
---

Fixed: several processes that open the same new SQLite file at the same moment no longer fail with "database is locked". Before, of the workers that started together on a new file, all but one could stop at startup. No data was lost, and a restart worked. This covers the SQLite stores of `@omega/core` for the process kernel, societies, the promotion ledger, managed sandboxes, realtime rooms and society side effects, the memory event log and the SQLite vector store of `@omega/memory`, and Studio's own database.

An open now waits for the others, usually for no longer than the store's `timeoutMs` and at most for about twice that. If the file is still locked then, the error of a core or memory store says which database could not be switched to WAL mode and why; the error of Studio's database says that another process has it open and what to do. The error keeps SQLite's `code` and `errcode`, and its message still contains "database is locked". A file that is already in WAL mode opens as before, without a wait.

Upgrade: nothing needs changing. When another process holds a file that is not in WAL mode yet, an open now takes up to about twice `timeoutMs` to fail, where it could fail at once. Pass a smaller `timeoutMs` to hear sooner; with `timeoutMs: 0` it fails at once, as before.
