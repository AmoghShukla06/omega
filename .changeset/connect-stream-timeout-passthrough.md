---
"@omega/cli": patch
---

Fixed: forward `firstByteTimeoutMs` and `streamIdleTimeoutMs` when constructing Vertex ADC, configured-OAuth, and Azure CLI chat models in `connect/backend.ts`, matching the existing OpenAI, Anthropic, and Google paths.
