---
"@omega/cli": patch
---

Fixed: a command that takes your agent spec, such as `omega run`, `omega eval`, `omega simulate` or `omega optimize`, no longer reports a crash in telemetry when it refuses that spec with `Agent contract blocked:` or `Invalid AgentSpec:`. It prints the same message and exits with the same code as before; only the `cli_crash` event is no longer sent. A refusal of an agent that Omega builds itself is still reported.

`omega worker` now says that the server returned a run record with an invalid agent spec when that happens, instead of showing the error as if it were about your own spec, and reports it as a crash.

A crash report about a refused agent spec, workflow or similar document now holds only the heading of the message, such as `Invalid AgentSpec`. The terminal still shows every reason. Crash reports also replace more forms of local path with `<path>`.
