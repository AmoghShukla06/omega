---
"@omega/cli": patch
---

Fixed: `omega web` now exits on Ctrl-C or SIGTERM while a request is being answered. It used to wait for the request, however long the model took. Running turns and evals now get 5 seconds to finish. The rest are cancelled, model call included: their callers get a 503 that says the server is stopping, or that message as the last frame of a stream, without the unfinished text. The command prints how many were cut off. A second signal cancels them at once, and the commands their tools started end with them, before the process exits by that signal. If they do not end, it exits after 2 seconds. A connection that does not close is dropped after 2 more seconds.
