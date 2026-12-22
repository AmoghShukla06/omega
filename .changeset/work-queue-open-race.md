---
"@omega/core": patch
---

Fixed: a file-backed work queue opened while another process was adding to the same log could miss what that process added, and then queue the same `idempotencyKey` a second time or lease an item another worker had just leased, so the work ran twice. Everything added during the open is now seen.

Upgrade: nothing to change. A log that already holds two items for one key keeps both; complete or fail the extra one.
