---
"@omega/cli": patch
---

Fixed: `omega serve` started with an invalid A2A public origin (`--public-origin`, `OMEGA_SERVE_PUBLIC_ORIGIN`, or `OMEGA_DEPLOY_PUBLIC_ORIGIN`) is no longer reported as `cli_crash` in usage telemetry. The refusal ("A2A public origin must be an absolute HTTPS origin (http only on a loopback host) without credentials, path, query or fragment.") is an expected configuration error; its message and exit code are unchanged.
