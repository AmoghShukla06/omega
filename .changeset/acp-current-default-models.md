---
"@omega/agent-server": patch
---

Fixed: the ACP editor integration works again when only a Groq or OpenRouter key is set. Its default models were ones those providers no longer serve, so every prompt failed with a "model not found" error. The defaults are now `openai/gpt-oss-120b` on Groq and `anthropic/claude-sonnet-4.6` on OpenRouter. A model you choose yourself is not changed.
