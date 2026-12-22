---
"@omega/cli": patch
---

Fixed: `omega chat` in a folder it cannot write to now says so before the first turn, with the path, the system error and the fix (`--session-store`). Before, a turn said only `write failed`, the welcome still promised `resume later`, `--json --events` said nothing, and the full-screen chat reported it only at exit. The `not saved to ...` lines name the cause and path too, `--json --events` writes a `run.warning` record before `run.finished`, and `--continue` says when saved sessions cannot be opened instead of reporting that there are none.
