---
"@omega/agent-server": patch
---

Changed: a LangGraph run list the mount filters itself (`GET /threads/{id}/runs` with `status=error`, `status=interrupted` or `limit=0`) reads the listed runs in list order and stops once `offset + limit` of them match. It reads them in at most 2 rounds: first `offset + limit` runs and at least 25 (every listed run when there are no more than twice that), then the rest. `limit=0` reads none. The page answered is the same as before, and each run is still classified by its own read.

- Fewer reads only when the thread lists more than twice `max(offset + limit, 25)` candidate runs. A status that no listed run has still reads every listed run.
- A project auth hook sees one `getRun` decision per run read, so it now sees none for runs after the filled page.
- A run after the filled page is never read, so a read of it that would fail no longer fails the list.
