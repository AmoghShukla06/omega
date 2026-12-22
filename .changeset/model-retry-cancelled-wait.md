---
"@omega/core": patch
---

Fixed: cancelling a model call that waits before a retry, for example for a rate limit, now ends the wait at once and no longer keeps the process alive. The call itself stopped, but the wait's timer ran on, up to the time the provider asked for.
