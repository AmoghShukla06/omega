---
"@omega/cli": patch
---

Fixed: `/merge-task` and `/merge-task all` remove a lane's checkout and branch only when the workspace holds all of that lane's changes, compared by content instead of file names. A lane that was applied in part or not at all, such as the second of two lanes that change the same file, stays, and the chat says which lane it kept and how to review it.

When only some of a lane's files were applied, its receipt, `/task` and `/tasks` say `applied in part` and name the files left. The lane is not merged: a task-tree node that depends on it, by any route and also in a resumed chat, waits until `/merge-task` applies the rest. Receipts saved by earlier versions keep their meaning.
