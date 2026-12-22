---
"@omega/cli": patch
---

Fixed: `omega auth logout --claude-token` removes the stored Anthropic OAuth token again. After the confirmation (a typed `y` or `--yes`) it printed that the anthropic entry "changed before it was removed", removed nothing and exited 1. It now removes that token and its refresh token, keeps every other entry as written, and exits 0. When the saved default backend is `anthropic` and no other Anthropic credential (environment, key file, `providers.json` or keyring) can serve it, the default moves to a vendor that is still stored, or is cleared, as `omega auth logout --anthropic` already does. The token is removed locally only; it is not revoked at Anthropic.
