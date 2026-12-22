---
"@omega/core": patch
---

Changed: Chat Completions requests sent straight to OpenRouter (`https://openrouter.ai/api/v1/chat/completions`) that carry tools or an earlier assistant turn now send `system`, `tools` and `lastMessage` cache markers when the request sets no `promptCache.breakpoints`, so agent loops on `anthropic/*` models reuse their cached prefix; a route with a `google/gemini*` model gets only the `lastMessage` marker, and any other model family stays unmarked. This changes what such calls cost: cache writes are billed at the provider's cache-write rate and later reads at its cache-read rate. One-shot requests with neither tools nor an assistant turn are unchanged, and so is a provider that sets an OpenRouter preset or the Auto Router. A hard spend budget prices the cache writes of an `anthropic/*` model at 1.25 times input when its price has no write rate. To keep a request unmarked, set `promptCache: { breakpoints: [] }` or `agent.promptCaching: false`.
