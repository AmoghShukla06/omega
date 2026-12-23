---
"@omega/cli": patch
---

Fixed: a `models.json` or `models.yaml` that starts with a UTF-8 byte order mark, as some Windows editors save it, loads. Before, a `models.json` with the mark, or a `models.yaml` with the mark and a comment on its first line, was reported as not valid and not used.
