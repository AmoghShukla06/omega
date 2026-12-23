---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a society named more than 5 roles runs instead of stopping with "Society tree flat role phase exceeds spanOfControl". Every named role is seated, and the members take turns within the run's width (`maxConcurrentSubtasks`, `--max-concurrent-subtasks`). In `omega chat`, `run_task_tree`, `drive_task_tree`, `advance_task_tree` and `run_task_tree_society` also pass on every role; before, those after the twelfth were dropped. A member limit you set (`--max-agents`) still decides how many roles are seated.

Upgrade: in `@omega/core`, `runSocietyTree` no longer refuses more `roles` than `spanOfControl`. To keep a hard limit, set `maxFlatRoleSlots`; more roles than that still throw `RangeError` before any model call.
