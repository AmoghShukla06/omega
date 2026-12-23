---
"@omega/core": patch
---

Fixed: `file_write` no longer silently replaces a large file with a small fragment of it. When the new content is less than half the size of an existing file of 4 KB or more, the write is refused and the file is left as it was; base64 content is held to the same rule. The error says `file_write` replaces the whole file, points the model at editing in place, and says how to replace it on purpose (`overwrite: true`). The tool description now says plainly that `file_write` replaces the whole file.
