---
"@omega/agent-server": minor
"@omega/cli": patch
---

Added: serve auth handler validation with opt-in deny-unmatched policy, doctor gateway access reporting, and line-mode approval/background/schedule alerts.

- Validate programmatic `omega serve` `auth` handler keys against the serve resource and action grammar at startup (an unknown key now stops startup instead of failing open), warn when custom auth handlers omit a `"*"` fallback, and add opt-in `unmatchedAuthPolicy: "deny"` to fail closed with HTTP 403 on unmatched routes (including when no `auth` table is passed).
- Add a read-only `gateway-access` check in `omega doctor` reporting local Telegram allowlist posture and hosted gateway channels, paired identities, and pending pairing codes without creating files or exposing tokens.
- Route line-mode `approval` (including to configured notify hooks and Telegram, with the audible bell reserved for approvals), background lane (`lane-settled`, `merge-pending`), and scheduled task (`schedule-fired`) events through the notification router.
