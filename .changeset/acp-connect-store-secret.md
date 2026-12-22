---
"@omega/agent-server": patch
---

Fixed: the ACP server now reads the `secret` field saved by `omega login` in `connect.json` (in addition to legacy `apiKey`, `accessToken`, and `token` fields) while keeping environment API keys ahead of stored keys, skipping `authMode: "oauth"` entries so subscription tokens are not sent as raw API keys, honoring `OMEGA_PROFILE` without falling back to the base home, and resolving `google` connect store entries for `OMEGA_BACKEND=google` or `gemini`.
