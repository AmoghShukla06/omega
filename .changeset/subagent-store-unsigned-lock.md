---
"@omega/core": patch
---

Fixed: a process killed while it took the lock of a `FileSubagentSessionStore` could leave a lock that names no owner, and every use of that store in the next 30 seconds failed with "Timed out acquiring subagent session store lock". A lock without a readable owner is now taken over after two seconds, within the time a caller waits anyway. A lock that names a living process is kept as before.
