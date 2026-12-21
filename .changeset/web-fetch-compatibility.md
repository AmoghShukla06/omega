---
"@omega/core": minor
---

Added: `web_fetch` and `web_fetch_many` now return the versioned `omega-web-fetch/v1` response contract with stable error codes, documented truncation and size limits, and offline golden coverage for HTML, JavaScript shells, PDFs, redirects and large pages.

Upgrade: nothing to change. `capabilityHandlerToFetch` returns, and the web search ports' `fetchImpl` takes, the same function types as before; the API report only swapped the names of two unexported `FetchLike` aliases.
