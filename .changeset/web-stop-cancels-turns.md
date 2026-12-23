---
"@omega/cli": patch
---

Fixed: `omega web` now exits on Ctrl-C or SIGTERM while a request is being answered. It used to wait for the request, however long the model took. Running turns, evals and voice transcriptions now get 5 seconds to finish. The rest are cancelled, model call included: their callers get a 503 that says the server is stopping, or that message as the last frame of a stream, without the unfinished text. The command prints how many were cut off. A second signal ends the process without waiting, and callers only see their connection close. While a process that a tool's command started is running, it is ended first, so it is not left behind: that takes up to 2 seconds, or some seconds more while Omega works through a large output. A third signal kills it. A connection that does not close is dropped after 2 more seconds.
