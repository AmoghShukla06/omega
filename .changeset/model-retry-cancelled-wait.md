---
"@omega/core": patch
---

Fixed: cancelling a model call that waits before a retry also ends the wait's timer. The call stopped at once, but the timer kept the Node process running until the wait was over, up to the time the provider asked for. `omega web` and other commands now exit as soon as they are stopped.
