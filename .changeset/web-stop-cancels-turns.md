---
"@omega/cli": patch
---

Fixed: `omega web` now exits on Ctrl-C or SIGTERM while a request is being answered. It used to wait for the request, however long the model took. Running turns and evals now get 5 seconds to finish. The rest are cancelled, model call included: their callers get a 503 that says the server is stopping, or that message as the last frame of a stream, without the unfinished text. The command prints how many were cut off. A second signal ends the process without waiting, and callers only see their connection close. While a tool's command, or a process it left in its process group, is running, that is ended first, which takes up to 2 seconds, or some seconds more while Omega works through a large output. A third signal kills it at once. A process started with `setsid` is in a group of its own and survives every signal. A connection that does not close is dropped after 2 more seconds.
