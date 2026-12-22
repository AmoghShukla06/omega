---
"@omega/cli": patch
---

Added: `omega chat` now runs tools with models that have no native tool calling. A model whose resolved `toolCalling` capability is `no` is asked for its tool calls as text, and each call goes through the usual approval, budget and retry checks. Start chat with `--text-tool-calling` to do the same for a custom or local model whose tool support is unknown. Replies do not stream in this mode, and chat says so once per model. A reply that does not ask for a tool, with both an `Action:` and an `Action Input:` line, is shown as the answer, whatever its length.
