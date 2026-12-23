---
"@omega/cli": minor
"@omega/agent-server": minor
---

Added: clearer limits and more even load for servers and workers.

- When `omega serve` is at its limit of concurrent runs, the `429` answer also carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`. In the Python client, `RateLimitError` has `retry_after`.
- `omega worker --provider chat-completions` takes several endpoints, by repeating `--base-url` or with a comma-separated `OMEGA_MODEL_BASE_URLS`. Concurrent calls are spread over them, and an endpoint that fails is left out for a while.
- `omega chat --initiator <id>`, or `OMEGA_INITIATOR`, records who started a run in its turn records. In CI the user who started the job is used when you set neither.
