---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a society no longer leaves out part of the work when there is more of it than members or teams. When the planner splits a request into more parts than there are members (`omega society run --route elastic --max-agents 3`, or the elastic route in `omega chat`), the extra parts are shared out among the members; before, they were dropped and the answer looked complete. Every team named in `parallelTeams` now runs; before, the fifth and later ones were dropped. More than 4 teams share one limit of 16 model calls at once, as many as 4 teams run (or `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` when it is set), so a run of many teams does not send more at once than one of 4.

Fixed: the run-wide limit (`runLimiter`, `--max-concurrent-subtasks`) now counts every model call of a society, not only its members' work: proposing roles, bidding, planning, naming a helper, the integrating step and the fix round take turns with the members. Before, every team's planning call started at once. Several societies that one member starts at once still plan side by side, on that member's one place. A paused member no longer keeps its place in the width: the others go on, and it takes one again when it is resumed.

Fixed: in line-mode `omega chat` (`--no-tui`, or piped), a model call of a society that the provider refuses with a rate limit is sent again after a wait, up to 6 times or as many as `--max-retries` or a saved `maxRetries` says (0: never). A team whose planning call still fails is named with the reason, the other teams' work is kept, and the run is reported as not delivered (`omega society run` exits 1). That team still works on generic subtasks, as before, but no longer counts as done because of it.

Fixed: a society stopped by its budget or time limit names the parts nobody finished, under the partial result and as `unfinished` in `omega society run --json`.

Fixed: a society's integrating step (`integrate`, and every team's with `--member-copies` or `/society-config member-copies on`) and its members' bids call no model when the budget or time runs out while they wait for their turn on a run-wide limit. Before, a run of many teams could send one more call per team after its budget was spent. The finished parts stay in the answer, and the step is recorded as not run, with the reason: in `SocietyRunResult.integration`, under the answer, and in `unfinished`.

Fixed: `runSocietyTree` keeps every node's finished work when the time is up while a helper is named, when the budget is spent while a hold keeps a helper from being named, and when it is spent before a helper's proof (`specialistAdmission`). Only the helper is skipped or refused; before, the run could be rejected with nothing. A cancel still ends the run.

Added: `SocietyRunResult.planningFailure` says why the planning call failed, when the run used its own fallback lanes for that reason.

Upgrade: a `runLimiter` of `n` now also bounds planning, so a run whose limit is narrower than the number of societies that plan at once can take longer; raise `n` to plan more of them at the same time.

<!-- api-compatible: @omega/core#SocietyRunResult - adds one optional field, planningFailure, set only on a run whose planning call failed; every value and every reader of the type that was valid before is still valid -->
