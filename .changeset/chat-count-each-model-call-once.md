---
"@omega/cli": minor
---

Fixed: the chat counts each model request once, and `/cost`, the session budgets and `--max-budget-usd` read the same count. A turn that was stopped or failed was not counted, or was counted wrong; it now counts what its answered requests used. The check after a file edit, `/plan`, a `/compact` you ask for, an agent started from a slash command, `delegate_to_society`, `plan_task_tree`, `wide_research` and a request that reported usage and was then sent again are counted too. Messages sent after `--max-budget-usd` stopped the chat add nothing.

Added: `/cost` lists the requests of the last turn, each with its tokens, price and the provider that answered it.

Added: `--allow-metered-failover` lets the full-screen chat move from a subscription that reached its limit to an API-key route that is billed per token (charges apply) without asking. Without it the chat asks first. One-shot, `--json` and `--classic` chats never move to another provider. After the switch the chat stays on the API-key route until you type the `/model` command that the card names.

Added: a chat on a provider with more than one account from `omega provider add` goes on with the next account when one is out of credit. That account is then tried last until its reset, for at most a day. The chat does not move when the model is given as `<provider>/<model>`, or when the first key came from `omega login`.

Added: `omega provider rotate <accountId>` checks a new API key and replaces the stored one. A key the provider rejects is refused; when the check cannot run, the key is saved and the output says it was not checked. A sign-in account is refused.

Fixed: `omega doctor`, `omega auth status` and `omega chat` report a settings or credential file that does not parse as invalid JSON.
