---
"@omega/cli": patch
---

Fixed: `omega chat --json` turn records, of failed turns too, now carry `sessionId`, so a script can continue the session without reading the trajectory file, and leave raw provider chunks and partial tool-call arguments out of `events`; a long turn's record was megabytes of them. With `--events`, the first `run.started` line carries `session_id`. The `--atif-path` trajectory keeps recording when a turn is retried after a transient model failure; it used to stop at the first attempt and under-report the turn's steps and cost.
