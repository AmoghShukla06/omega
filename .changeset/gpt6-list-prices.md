---
"@omega/core": patch
---

Fixed: `gpt-6.2-astra`, through OpenAI or OpenRouter, is now priced at its standard rate: $8 input and $40 output per million tokens, with $0.40 cached input and $10 cache writes. It was listed at $3 and $18, so a spend budget could let through more than twice its limit, and `omega chat` showed too low a cost. A budget for this model now stops after fewer calls, because each call counts for more.

`gpt-6.1-terra` and `gpt-6-luna` now have a built-in price too, so a spend budget that blocks (the default) accepts them without a `priceTable`.

Three costs are still counted too low for all three models. Above 272,000 input tokens, a request costs twice the input price, cached input and cache writes included, and 1.5 times the output price, and a budget counts the lower price. With an OpenAI API key, `omega chat` uses OpenAI's priority tier by default, which costs twice the standard rate that `/cost` and `--max-budget-usd` count. On the `openai:` route, cache writes are counted at the input rate.

`gpt-6.2` keeps a built-in price, now the one of `gpt-6.2-astra`. Neither price list has a model with the short name, but a gateway may serve it.
