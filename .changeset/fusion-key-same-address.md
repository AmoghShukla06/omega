---
"@omega/core": patch
---

Fixed: the fusion model uses the main provider's key only when both use the same address. With its own address and no `OMEGA_FUSION_API_KEY`, no key is sent.

Upgrade: set `OMEGA_FUSION_API_KEY` when the fusion model has its own address (`OMEGA_FUSION_BASE_URL`). Set `OMEGA_FUSION_BASE_URL` or `OMEGA_MODEL_BASE_URL` when you use `OMEGA_FUSION_MODEL`: there is no default address any more, and `createClthFusionProvider` throws without one.
