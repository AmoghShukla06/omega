---
"@omega/memory": patch
---

Fixed: a running `DreamScheduler` no longer misses a change that another process saves to the schedule file at the moment the scheduler reads or saves that file. Before, if you turned dreaming off or lowered `maxCostUsd` at that moment, the scheduler kept the old values until the file changed again, and could run a dream and spend against the old limit. It now reads the change on its next tick.
