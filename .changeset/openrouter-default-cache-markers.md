---
"@omega/core": patch
---

Changed: Chat Completions requests sent straight to OpenRouter (`https://openrouter.ai/api/v1/chat/completions`) that carry tools or an earlier assistant turn now send `system`, `tools` and `lastMessage` cache markers when the request sets no `promptCache.breakpoints`, so agent loops on `anthropic/*` models reuse their cached prefix. This holds when every model the provider names is an `anthropic/*` model and no preset or Auto Router is configured; any other route, `google/gemini*` included, stays unmarked unless the request asks for a marker. This changes what such calls cost: cache writes are billed at the provider's cache-write rate and later reads at its cache-read rate. One-shot requests with neither tools nor an assistant turn are unchanged. To keep a request unmarked, set `promptCache: { breakpoints: [] }` or `agent.promptCaching: false`.
