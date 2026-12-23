---
"@omega/agent-harness": patch
---

Fixed: the example model names that the agent harness shows when it needs a model, and the ones in the docs and examples, are current again. The DeepSeek example is now `deepseek:deepseek-flash` and the xAI example `xai:grok-4.3`. DeepSeek has ended `deepseek-chat`, so a copied example failed with a "model not found" error. xAI has retired `grok-4` and answers it with `grok-4.3`.
