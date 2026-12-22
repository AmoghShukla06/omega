---
"@omega/core": minor
---

Added: `maxConcurrentSubtasks` in the named-team run options sets how many members work at once, and `memoryTools` takes `scope: "agent"`, which keys saved facts by the running agent's id.
Upgrade: nothing to change. Both options are optional, and a team or a tool set without them behaves as before.
