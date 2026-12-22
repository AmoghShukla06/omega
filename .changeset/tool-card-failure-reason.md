---
"@omega/cli": patch
---
Fixed: a tool that returns its own failure, such as `edit_file` when the text to replace is not in the file, now shows the reason on its card, for example `failed · edit 1: oldString not found`. The card used to say `done` next to the failed mark, and a failed `file_write` could say `wrote <path>`.
