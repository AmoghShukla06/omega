---
"@omega/core": minor
"@omega/cli": minor
---

Fixed: `omega chat` counts an OpenAI call at the price of the service tier that served it. With an OpenAI API key the chat asks for the priority tier by default, but `/cost`, `--cost-budget-usd` and `--max-budget-usd` counted the standard price, about half of what most models cost there. A call served at the standard tier still counts at the standard price. When OpenAI's page has no priority price for a model, the call counts at twice the standard price.

A call with more than 272,000 input tokens now counts at the long-prompt price for `gpt-5.4` and the GPT-6 models, on OpenAI and on OpenRouter. The cost budget of `omega society run` counts both the same way.

Upgrade: a chat with `--max-budget-usd`, or a society run with `--cost-budget-usd`, on an OpenAI API key now stops after fewer calls, because each call counts for what it costs. To get more calls from the same budget, use `/fast off` in the chat, which asks for the standard tier, or raise the limit.

Added: `@omega/core` exports `modelCallPrice`, which gives the price of one call from its service tier and prompt length, and `modelRequestServiceTier`, which gives the tier a provider will ask for. `spendBudget` does not use them: it still counts one price per model.
