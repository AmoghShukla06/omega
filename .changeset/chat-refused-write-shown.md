---
"@omega/cli": patch
---

Fixed: `omega chat` no longer shows a refused `file_write` as done. When the tool refuses a write (for example one that would delete most of a large file), the line-mode card says `refused, nothing written:` with the reason instead of `applied`, and the full-screen interface says `refused, nothing written` instead of `wrote <path>`. In the full-screen interface an `edit_file`, `file_delete` or `file_move` call that reports a failure now says `failed` instead of `done`.
