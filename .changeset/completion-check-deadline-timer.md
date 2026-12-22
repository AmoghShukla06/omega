---
"@omega/core": patch
---

Fixed: the completion check asks the sandbox nothing more once its time budget is spent, even when the deadline timer fires while the system clock still reads a moment short of the deadline.
