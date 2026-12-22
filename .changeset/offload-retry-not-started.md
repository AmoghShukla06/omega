---
"@omega/cli": patch
---

Fixed: a runner that drains the `/offload` queue can now report that a handoff never started, and Omega puts that handoff back to `pending` and tries it again, at most twice, after 1 and then 5 seconds. Any other failure is still never retried, because the task may already have done some work. `/offload list` and `/offload review` show the retry time, and say when a failed handoff may have started so you can check for its work before you run it again. Queues saved by earlier versions still load, and the public CLI still ships no runner for this queue.
