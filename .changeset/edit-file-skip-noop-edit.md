---
"@omega/core": patch
---

Fixed: an `edit_file` call with several edits no longer fails as a whole when one of them has the same `oldString` and `newString`. That edit is skipped, the other edits are applied, and the result lists it under `skippedEdits` (for example "edit 2 skipped: oldString and newString are identical"). A call where every edit is a no-op is still refused. Before, the model had to resend the whole batch, and after a few failed retries models often switched to editing files through the shell, which skipped the edit tool's diff.
