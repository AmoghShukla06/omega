---
"@omega/core": patch
---

Fixed: work queues that several processes on one machine open on the same file no longer lose sight of each other while they open. With `createWorkQueue({ filePath })`, a job or a lease that another process wrote at the moment your process opened the log could be missed for good. The same `idempotencyKey` was then queued twice, or two workers ran the same job and the first one's `complete` was refused with `stale_lease`. An open now continues from exactly the point in the log it has read, so the next call sees every event written since. A queue opened while the log ends in a half-written line, left by a process that was stopped, no longer fails later with `corrupt_event_log` when that line happens to end in a digit. When a process was stopped after it wrote a whole event but before the end of the line, queues that were already open did not see that event and could add or lease the same job again. They now see it.

With `createWorkQueueSqliteEventStore`, several processes that opened a new database file together could fail at once with "database is locked". The open now waits for the others, usually for no longer than `timeoutMs` (5 seconds by default) and at most for about twice that. If the file is still held then, it throws a `WorkQueueError` with the code `lock_timeout`.

Upgrade: nothing needs changing. Existing JSONL logs and SQLite files open as they are. Update every process that shares a queue, because one on an older version can still miss an event. A log that already holds the same job twice keeps both entries; complete or fail the extra one.
