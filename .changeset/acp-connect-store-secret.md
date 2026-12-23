---
"@omega/agent-server": patch
---

Fixed: the ACP server now reads the `secret` field saved by `omega login` in `connect.json` (preferring `<OMEGA_HOME>/connect.json` before `<OMEGA_HOME>/.omega/connect.json`, in addition to legacy `apiKey`, `accessToken`, and `token` fields) while keeping environment API keys and `AGENTCC_API_KEY` ahead of stored keys, honoring `OMEGA_MODEL_BASE_URL` / `OPENAI_BASE_URL` when a model or backend is named, skipping `authMode: "oauth"` entries so subscription tokens are not sent as raw API keys, honoring `OMEGA_PROFILE` without falling back to the base home, and resolving `google` connect store entries for `OMEGA_BACKEND=google` or `gemini`.
