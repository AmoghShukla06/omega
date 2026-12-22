---
"@omega/core": patch
---

Fixed: when `file_write` with `mode: "append"` cannot read the file first, the refusal gives the reason, for example a protected path, a path outside the workspace or a folder. It no longer suggests `overwrite` for a file it could not read, which could make a model replace the file it meant to extend.
