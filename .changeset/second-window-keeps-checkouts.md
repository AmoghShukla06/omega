---
"@omega/cli": patch
---

Fixed: closing a second window on the same session no longer deletes the checkouts and branches of tasks that run, or ran, in the first one. A window now removes only the checkouts of tasks it ran itself. A resumed session's older checkouts stay until they are merged, or the age sweep removes those of finished tasks; an interrupted task keeps its checkout so that it can be resumed.
