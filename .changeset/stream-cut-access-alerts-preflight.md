---
"@omega/agent-server": patch
"@omega/cli": patch
---

Improve mid-stream drop diagnostics, serve auth policy checks, doctor gateway access reporting, line-mode notifications, and startup preflight checks:

- Classify mid-stream connection cuts (`ModelStreamInterruptedError`, `UND_ERR_SOCKET`, `ERR_STREAM_PREMATURE_CLOSE`, `ECONNABORTED`) as dropped connections across line, TUI, and one-shot modes instead of suggesting `/model`.
- Validate programmatic `omega serve` auth handler keys at startup, warn when custom auth handlers omit a `"*"` fallback, and add opt-in `unmatchedAuthPolicy: "deny"` to fail closed on unmatched routes.
- Report gateway channel, allowlist, and pairing policy (plus unwritable state directories) in `omega doctor` without leaking tokens or secrets.
- Route line-mode approval, background lane (`lane-settled`, `merge-pending`), and scheduled task (`schedule-fired`) alerts through the notification router with BEL (`\x07`) fallback when OSC-9 is unsupported and DECSET 1004 focus suppression.
- Add startup preflight helpers to verify Omega state folder writability and bounded-timeout HTTPS/TLS reachability with redacted TLS setup remediation.
