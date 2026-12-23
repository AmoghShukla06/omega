---
"@omega/cli": patch
---

Fixed: invalidate live session credentials on sign-out or external key removal/rotation, include `providers.json` and `auth.json` keys in `/logout all` and live/persisted output redaction, resolve vendor aliases and `/signout` in TUI `/logout`, ask for confirmation before deleting stored keys, and clear stale project `.omega/chat.config.json` backend pins on logout.
