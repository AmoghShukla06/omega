---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `/undo` gives back the exact bytes of a file that was not UTF-8, for example Latin-1 or UTF-16, after `file_write`, `/save --force` or `/export --force` replaced it, and `/redo` writes a file sent as base64 as its bytes. Both wrote changed text before.

Where the full-screen chat has only a text diff of the old content, as with full access, after `edit_file` or in a long session, `/undo` now writes a file only when it can show that the result is exactly the old file. Otherwise it names the file and leaves it alone. This also covers a file that changed since, even far from Omega's edit. It empties a file that was empty before instead of deleting it, and it no longer needs a Git repository. For this, the results of `file_write` and `edit_file` carry the SHA-256 of the old content in `evidence.previousSha256`. The model does not see it.
