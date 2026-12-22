---
"@omega/cli": patch
---

Fixed: `/undo` gives back the exact bytes of a file that was not UTF-8, for example Latin-1 or UTF-16, after `file_write`, `/save --force` or `/export --force` replaced it, and `/redo` writes a file sent as base64 as its bytes. Both wrote changed text before. Where the full-screen chat has only a text diff of the old content, `/undo` says that it cannot give the file back and leaves it alone.
