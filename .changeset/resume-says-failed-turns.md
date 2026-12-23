---
"@omega/cli": patch
---

Fixed: when a session is resumed, a turn that failed is no longer counted as a restored turn. Chat now says, for example, `1 turn restored, 1 failed; the last turn failed: upstream unavailable`, in the full-screen and the line-mode chat and after `/resume`. With `--json`, `restoredTurns` still counts every turn, and the new fields `failedTurns` and `lastFailure` are there when a turn failed.
