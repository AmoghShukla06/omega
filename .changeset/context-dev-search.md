---
"@omega/core": minor
---

Changed: web search can use Context.dev. `CONTEXT_DEV_API_KEY` (or `OMEGA_CONTEXT_API_KEY`) turns it on, and `SEARCH_PROVIDER_AUTO_ORDER` now lists `"context"` between `"you"` and `"perplexity"`.

Upgrade: code that compares `SEARCH_PROVIDER_AUTO_ORDER` with a fixed list, or reads it by position, should expect `"context"` after `"you"`. A host with a Context.dev key and a Perplexity, Serper or SerpApi key, and no `OMEGA_SEARCH_PROVIDER`, now searches with Context.dev; set `OMEGA_SEARCH_PROVIDER` to keep the provider it used before.
