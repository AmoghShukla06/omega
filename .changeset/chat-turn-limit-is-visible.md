---
"@omega/cli": patch
---

Fixed: a turn that `--max-turns` cut short no longer looks finished. The full-screen chat prints a line saying the turn limit stopped it, and the status bar reads `■ stopped at the turn limit after 18s` instead of `✓ done in 18s`. With `omega chat --json --events`, the `run.finished` record has a `stop_reason`, such as `turn_limit`, and so has `omega run --events` when a run uses every round it may take; `status` and the exit code are unchanged.

Fixed: the full-screen chat no longer adds `Tool not run` to an answer because the message said something like "one call per step".
