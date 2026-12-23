---
"@omega/agent-harness": patch
---

Fixed: the example model names that the agent harness shows when it needs a model, and the ones in the docs and examples, exist again. The DeepSeek example is now `deepseek:deepseek-flash` and the xAI example `xai:grok-4.3`. The providers have ended `deepseek-chat` and `grok-4`, so a copied example failed with a "model not found" error.
