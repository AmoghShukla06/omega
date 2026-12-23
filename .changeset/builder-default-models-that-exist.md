---
"@omega/core": patch
---

Fixed: an agent built from a brief, a template or the personal kit with only a Gemini or a DeepSeek key gets a model that exists. The defaults were `google:gemini-3-flash`, which the Gemini API never had, and `deepseek:deepseek-chat`, which DeepSeek has ended. They are now `google:gemini-3.5-flash-lite` and `deepseek:deepseek-flash`.

Upgrade: nothing to do for new agents. In an agent file built earlier, replace the old model by hand. `OMEGA_MODEL` still wins over these defaults.
