---
"@omega/core": minor
"@omega/studio-protocol": minor
"@omega/studio": minor
---

Fixed: pausing, resuming, stopping or steering a society member in Studio acts on the society the screen shows, not on another one that shares its task ids. Two societies that run at once in one Studio run and declare the same `societyId` have the same task ids, and a member action went to the first of them. The Studio Society screen now sends the society it shows with each member action, and `POST /studio/v1/runs/{runId}/society/members/{taskId}/control` takes it as an optional `society` (the `society` of the run's society frames). An action on a task id that several running societies share, and that names none, is refused with 409 `run_not_steerable`, which lists the societies, and nothing is done. A run with one society behaves as before. A half-typed steer note clears when the screen moves to another society or member, so it cannot be sent to the wrong one.

Upgrade: nothing to change. `@omega/core` adds `societyTreeControlHasTask(control, taskId)`, which says whether a live tree's control knows a task id without acting on it.
