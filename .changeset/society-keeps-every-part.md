---
"@omega/cli": patch
---

Fixed: a society no longer leaves out part of the work when there is more of it than members or teams. When the planner splits a request into more parts than there are members (`omega society run --route elastic --max-agents 3`, or the elastic route in `omega chat`), the extra parts are shared out among the members; before, they were dropped and the answer looked complete. Every team named in `parallelTeams` now runs; before, the fifth and later ones were dropped. More than 4 teams share one width (4 members at once by default, or `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY`), so they take turns.
