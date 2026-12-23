---
"@omega/cli": patch
---

Fixed: in full-screen chat, once the session has passed `--token-budget` or `--cost-budget-usd`, a turn on `/route society`, `/route elastic` or `/society-mode` is now answered by the lead, with one line that says the budget is used up and no team was started. Before, every later question still went to the team, which could make no model call, so each one got the same "stopped at the session token budget" text instead of an answer. A team the budget stops partway still ends with its finished work, as before.
