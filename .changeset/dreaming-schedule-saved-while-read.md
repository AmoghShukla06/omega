---
"@omega/memory": patch
---

Fixed: a running `DreamScheduler` no longer misses a change that another process saves to the schedule file right after the scheduler has read or saved that file. Before, if you turned dreaming off or lowered `maxCostUsd` at that moment, the scheduler kept the old values until the file changed again, and could run a dream and spend against the old limit. It now reads the change on its next tick. A change saved just before the scheduler writes its own save can still be overwritten by it; the file then shows the values the scheduler saved.
