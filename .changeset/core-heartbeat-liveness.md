---
"@omega/core": patch
---

Fixed: a heartbeat of a durable run in the SQLite store updates only the run's liveness time and no longer rewrites the whole record.
