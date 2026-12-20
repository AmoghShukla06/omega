---
"@omega/agent-server": patch
"@omega/studio": patch
---

Added: `omega serve` now exposes stable operator metrics on `/metrics` for request rate, run queue depth, model calls and latency by provider, error classes, and reported token totals, with privacy-preserving labels and alert examples in the deployment guide.
