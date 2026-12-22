---
"@omega/agent-server": patch
"@omega/cli": patch
"@omega/studio": minor
---

Fixed: `omega serve` no longer goes dead without a word when its worker keeps exiting. After three exits within 30 s, or a restart that cannot load the project, the server used to stay up, answer 503 to everything and never start a worker again. It now starts one again by itself after 30 s, then after twice as long each time, up to 5 minutes, and writes a line to stderr for every exit, wait and restart. `omega runs` and the other commands that call the server print the reason the worker does not run instead of only `HTTP 503`. `omega dev` still waits for you to save a file. `StudioWorkerHost.start` takes `serveRetryMs`, the first wait.
