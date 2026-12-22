---
"@omega/core": patch
---

Changed: Chat Completions requests sent straight to OpenRouter (`https://openrouter.ai/api/v1/chat/completions`) that carry tools or an earlier assistant turn now send `system`, `tools` and `lastMessage` cache markers when the request sets no `promptCache.breakpoints` and every model on the route is an `anthropic/*` model, so agent loops reuse their cached prefix. The default is off under an OpenRouter preset or the Auto Router, which can choose other models, and a `google/gemini*` model gets its `lastMessage` marker only when the request asks for it. This changes what such calls cost: cache writes are billed at 1.25 times the input rate and later reads at the cache-read rate, and spend limits and `/cost` price those writes at that rate. One-shot requests with neither tools nor an assistant turn are unchanged. To keep a request unmarked, set `promptCache: { breakpoints: [] }` or `agent.promptCaching: false`.
