---
"@omega/cli": patch
---

Fixed: a `/schedule` time too far ahead to be a date (`/schedule in 99999999d …`) is refused as a bad duration. Before, it ended the chat with `Invalid time value`, and in a trusted folder the saved task ended every later full-screen chat there too. A stored task without a usable time or trigger is now skipped and left in `.omega/scheduled-tasks.json`, and `/schedule list` in line mode says how many were skipped.
