---
"@omega/core": patch
---

Fixed: the built-in prices of `openrouter:google/gemini*` models counted a cache write too low. `gemini-3.5-flash` was charged only OpenRouter's storage part, $0.08333 per million tokens, and the others only the input rate. A write costs both, so `gemini-3.5-flash` is now $1.58333, for example, and `/cost` and USD budgets count the full amount for every cache write a reply reports.

A hard USD budget sets the write rate aside only for a request that carries a cache marker, so a request without one is reserved at the input rate. When its reply reports cache writes all the same, they are charged at the write rate. For models OpenRouter's list does not have (`gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-3-pro`, `gemini-4`), the write rate is an estimate that uses the highest storage price it lists for a Flash or a Pro model.

Upgrade: with `@omega/core`'s built-in prices there is nothing to change; a USD budget on an `openrouter:google/gemini*` model that writes to the cache can stop sooner, because those writes now count in full. If your own `priceTable` sets `cacheWritePerMillionUsd` for such a model:

- A request without a cache marker used to be reserved at that rate and is now reserved at `inputPerMillionUsd`, so a tight budget can admit slightly more calls. Reported cache writes are still charged at your rate.
- The rate must be the whole price of a write: input plus storage. If you copied the old `0.08333` for `openrouter:google/gemini-3.5-flash`, change it to `1.58333`.
