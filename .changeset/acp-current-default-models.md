---
"@omega/agent-server": patch
---

Fixed: the ACP editor integration works again when only a Groq or OpenRouter key is set. Its default models were ones OpenRouter no longer serves and Groq no longer serves to free and developer accounts, so prompts failed. The defaults are now `openai/gpt-oss-120b` on Groq and `anthropic/claude-sonnet-4.6` on OpenRouter. A model you choose yourself is not changed.
