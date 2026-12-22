---
"@omega/cli": patch
---

Fixed: an agent spec that Omega refuses is no longer reported as a crash in telemetry. When a command such as `omega run` or `omega eval` stops with `Agent contract blocked:` or `Invalid AgentSpec:`, it prints the same message and exits with the same code as before, and only the `cli_crash` event is no longer sent.

`omega worker` now says that the server returned a run record with an invalid agent spec when that happens, instead of showing the error as if it were about your own spec.
