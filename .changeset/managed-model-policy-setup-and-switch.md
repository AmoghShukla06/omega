---
"@omega/cli": patch
---

Fixed: `omega setup` now fails closed when the system managed settings file is unreadable and enforces the managed model policy across detected ready backends, `--json`, interactive API-key/OAuth/Claude Code setup, and headless `--answers` verification/apply instead of reporting "Ready".

Provider-switch refusals now consistently name the managed policy across automatic failover skip notices, TUI model/onboarding switches (including unconfigured providers and unreadable settings), `omega auth switch`, and the TUI auth-providers overlay. Line-mode `/model` now also applies `permittedBackend` at the post-resolution rebind boundary alongside its pre-switch check, with end-to-end coverage proving blocked models are never called.
