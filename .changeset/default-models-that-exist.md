---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a new key for DeepSeek, Moonshot, NVIDIA NIM, Together AI, Fireworks AI, Upstage, Sarvam or SambaNova works again without naming a model. Omega's default for each of them was a model the provider has ended, so the first message failed with a "model not found" error. The defaults are now `deepseek-flash`, `kimi-k3.1-pro`, `nvidia/nemotron-3-ultra-550b-a55b`, `zai-org/GLM-5.3-Flash`, `accounts/fireworks/models/glm-5p3-flash`, `solar-pro-4`, `sarvam-105b` and `MiniMax-M3.1-Flash`, and the ended defaults are gone from the bundled model list. Long conversations on `sarvam-105b` are now shortened before its 128,000-token window is full.

Upgrade: a model you chose or saved yourself is not changed. If your saved default is one of the ended models, run `omega setup --provider <provider>` once, or name a model with `--model`. The new defaults have other prices than the old ones: check the provider's price page if you left the model out on purpose.
