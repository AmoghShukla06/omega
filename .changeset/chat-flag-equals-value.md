---
"@omega/cli": patch
---

Fixed: `omega chat --flag=value` now means the same as `--flag value` for every flag that takes a value. `--max-turns=2`, `--session-store=<path>`, `--memory-store=<path>`, `--project=<id>`, `--token-budget=<n>` and others were accepted and then ignored, so a turn had no cap and a session went to the project's shared store. A bad value such as `--max-turns=abc` is refused, and so is a value that starts with `--`, as after a space. `--title=--x` still names a title.
