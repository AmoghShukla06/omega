---
"@omega/cli": patch
---

Fixed: `/model openai/<model>` in the full-screen chat asks for an OpenAI key and saves it for OpenAI. When neither company was connected it asked for an OpenRouter key instead, because OpenRouter lists the same id. The model you name is also kept when the key completes setup or starts a session that could not start; before, the provider's default model replaced it.
