---
"@omega/cli": minor
---

Changed: `omega society run --max-agents` takes any whole number of members, or `unlimited` (also `0`) for no member limit, on every route; it was 1 to 5 on `fixed` and `tree` and 1 to 32 on `elastic`. On `elastic` one run can now have thousands of members: `--max-concurrent-subtasks <n>` sets how many work at once, any whole number on every route, and the rest wait their turn. Without it, elastic runs `--max-agents` members at once up to 32, as before, and above 32 at most min(32, 2 x CPU cores). The society tree on `fixed` and `tree` still seats at most 5 members per team, so a larger value runs at 5 instead of being refused; `omega chat` with `--society-max-agents` above 5 on the fixed route now runs too. The run's budgets bound the run, not the member count: on `elastic` a spent `--token-budget` or `--cost-budget-usd` starts no further member. Past 50 members the text report lists the first 50; `--json` lists every member.

Upgrade: nothing to change. The default limits are unchanged (5 members on `fixed` and `tree`, 8 on `elastic`, 4 at once), and `--max-agents` now accepts any count. `--max-concurrent-subtasks` no longer needs `--member-copies`; with `--member-copies` it still takes 2 to 32.
