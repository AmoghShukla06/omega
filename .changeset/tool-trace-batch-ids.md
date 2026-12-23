---
"@omega/core": minor
---

Added: tool calls that are dispatched together in a parallel batch now carry `batchId` and `lane` on their `tool.started` and `tool.finished` trace events and in their result's `metadata`, including a call of the batch that is refused without running (for example past `maxToolCalls`). Every call of a batch shares one `batchId`, built from the turn and the plan (`turn-<turn>.call-<first plan index>`), so the same plan gives the same ids and digests over trace data stay deterministic. `lane` is the call's position in the model's order, so a trace consumer can put the calls back in that order whatever order they finished in. Exported tool spans carry them as `omega.tool.batch_id` and `omega.tool.lane`, and both are on the OTLP attribute allowlist. This is observability only: which calls run together, their order and their timing do not change.

Upgrade: a call that runs alone (a serial call, a run of one, or any call at the default `toolConcurrency` of 1) gets neither field, so its trace and result keep their exact shape. With `toolConcurrency` above 1, code that compares a batched call's tool event data or result `metadata` exactly should expect the two extra keys.
