---
"@omega/core": patch
---

Fixed: the built-in prices of `openrouter:google/gemini*` models counted a cache write too low. `gemini-3.5-flash` was charged only OpenRouter's storage part, $0.08333 per million tokens, and the others only the input rate. A write costs both, so `gemini-3.5-flash` is now $1.58333, for example, and `/cost` and USD budgets count the full amount for requests that ask for a cache marker.

A request without a marker costs what it did before, and a hard USD budget sets the write rate aside only for a request that carries one. Where OpenRouter publishes no storage price (`gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-3-pro`, `gemini-4`), the price is an upper estimate that uses the highest one it publishes for a Flash or a Pro model.
