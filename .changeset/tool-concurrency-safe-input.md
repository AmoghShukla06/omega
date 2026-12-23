---
"@omega/core": minor
---

Added: `ToolDefinition.isConcurrencySafe(input)`, an optional per-call check that decides from a call's arguments whether the call may run in a parallel batch. It is separate from `readOnly`: a tool can keep `readOnly: true` and still make a call that pages through a cursor run alone, or let calls run together without being read-only. Only an answer of exactly `true` counts; a throw, a promise or any other value makes the call run alone, and approval, `repeatPolicy`, the serial execution-order marker and the other barriers still apply. The runtime asks once per call and not at all when `toolConcurrency` is 1. A tool without the check is planned as before. The built-in `shell` answers `false` and `file_read` answers `true`, which matches how their annotations already planned them.
