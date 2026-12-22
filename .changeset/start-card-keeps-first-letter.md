---
"@omega/cli": patch
---

Fixed: a message typed on the start card or in the setup steps keeps its first character when it begins with `1`, `2`, `L`, `S` or `i`; those keys were taken as shortcuts and dropped from the text. On the start card `1` and `2` now both only highlight their row, and Enter confirms it; before, `2` opened the full tour at once.
