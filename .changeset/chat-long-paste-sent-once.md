---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a long message, such as a pasted log, is sent to the model once per request. `omega chat` keeps a message over 2,000 characters in project memory as a short note with its length, start and end, and shortens one an earlier version stored whole when it is recalled, so one paste no longer enlarges every later session. The context manager's `[ANCHOR:GOAL]` message shows only the start and end of a goal over 2,000 characters while the user message that holds it is in the same request; after that message is dropped, the goal is shown as before.

Upgrade: no code change is needed. A consumer that reads the `[ANCHOR:GOAL]` message of a request now sees a shortened goal in that case; read the user message for the whole text.
