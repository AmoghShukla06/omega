---
"@omega/cli": patch
---

Changed: `/cloud <task>` queues a task for an E2B or Daytona sandbox, like `/offload --target hosted <task>`. This version has no runner for that queue, so the task stays queued and nothing runs. The replies of `/cloud` and `/offload` now say so, and no longer name `omega worker --watch`, which works on another queue.

Upgrade: a task queued in a Git repository whose `origin` is an HTTP or HTTPS address now also records that address and the commit. An older Omega does not accept a queue that holds such a task: it runs nothing from it, and its next `/offload` moves the file aside and starts a new one. This matters only if you go back to an older version, or use two versions in one folder.
