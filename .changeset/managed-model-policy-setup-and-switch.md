---
"@omega/cli": patch
---

Fixed: `omega setup` now fails closed when the system managed settings file is unreadable and enforces the managed model policy across detected ready backends, `--json`, interactive API-key/OAuth/Claude Code setup, and headless `--answers` checks/apply/smoke without altering default behavior when no managed policy is present.

Provider-switch refusals now consistently name the managed policy across automatic failover skip notices, TUI model/onboarding switches (including unconfigured providers and unreadable settings), `omega auth switch`, and the TUI auth-providers overlay, while passing the stored credential's login method and permitting providers that can serve at least one allowed model. Line-mode `/model` now also applies `permittedBackend` at the post-resolution rebind boundary alongside its pre-switch check.
