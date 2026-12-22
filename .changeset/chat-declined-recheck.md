---
"@omega/cli": patch
---

Fixed: declining a step while `omega chat` re-checks its answer no longer leaves a wrong "all tests pass" unmarked. An edit you decline does not hide the failing test run before it, and when you decline the re-check itself, or a command after the last code change with no check left, the answer gets a line that says so. The turn is stored as a warning instead of a pass.
