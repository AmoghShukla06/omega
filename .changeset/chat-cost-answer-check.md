---
"@omega/cli": patch
---

Fixed: `/cost`, the status line, `--token-budget` and `--cost-budget-usd` in `omega chat` now count the model calls of the built-in answer check, which were left out of the session's tokens. On the Future AGI gateway each such call is billed once, as its own.
