---
"@omega/cli": patch
---

Fixed: stopping `omega web` with Ctrl-C or SIGTERM now also stops the turns and evals that are still running. It used to wait for them, for as long as a model retry took, and kept calling the model in the meantime. Their callers get a 503 that says the server is stopping, and a line on stderr says how many were cancelled. A connection that does not close is dropped after 2 s.
