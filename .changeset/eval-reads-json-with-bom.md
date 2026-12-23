---
"@omega/cli": patch
---

Fixed: `omega eval`, `omega simulate`, `omega optimize`, `omega contract` and the `omega workflow` commands now read JSON files saved with a UTF-8 byte order mark, which Windows editors can add. If a file is not valid JSON, the error no longer quotes the start of the file.
