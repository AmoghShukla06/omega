---
"@omega/agent-server": patch
---

Fixed: the ACP server now reads the `secret` field saved by `omega login` in `connect.json` (in addition to legacy `apiKey`, `accessToken`, and `token` fields) and resolves `google` connect store entries when `OMEGA_BACKEND=google` or `gemini` is selected.
