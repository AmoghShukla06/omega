---
"@omega/core": patch
---

Changed: Chat Completions requests sent straight to OpenRouter (`https://openrouter.ai/api/v1`) that carry tools or an earlier assistant turn now send `system`, `tools` and `lastMessage` cache markers by default when the model and every fallback are `anthropic/*`, so agent loops reuse their cached prefix. The `system` marker goes on the leading instructions, so a system message added later does not move it. A route with a preset, an `@preset/` model or the Auto Router gets no default marker, nor does one with any other model family. That includes `google/gemini*`, alone or as a fallback: ask for its marker with `promptCache: { breakpoints: ["lastMessage"] }`.

This changes what such calls cost: cache writes are billed at 1.25 times the input rate and later reads at the cache-read rate. Omega's built-in `openrouter:anthropic/*` prices now carry that write rate, and a hard USD budget uses it even when your own price table has none, so `/cost` and budgets count the writes. One-shot requests with neither tools nor an assistant turn are unchanged. To keep a request unmarked, set `promptCache: { breakpoints: [] }` or `agent.promptCaching: false`.
