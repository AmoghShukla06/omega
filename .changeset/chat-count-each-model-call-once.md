---
"@omega/cli": minor
---

Fixed: the chat counts each model request once, and `/cost`, the session budgets and `--max-budget-usd` read the same count. A turn that was stopped or failed was not counted, or was counted wrong; it now counts what its answered requests used. The check after a file edit, `/plan`, a `/compact` you ask for, an agent started from a slash command, `delegate_to_society`, `plan_task_tree`, `wide_research` and a request that reported usage and was then sent again are counted too. Messages sent after `--max-budget-usd` stopped the chat add nothing.

Added: `/cost` lists the requests of the last turn, each with its tokens, price and the provider that answered it.

Added: `--allow-metered-failover` lets a subscription route that reached its limit fail over to an API-key route that is billed per token (charges apply). Without it the full-screen chat asks first and a headless run stops.
