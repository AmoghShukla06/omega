---
"@omega/core": minor
---

Added: `DeferredTraceSink` is an opt-in wrapper that takes per-chunk stream trace writes off the token path: `new DeferredTraceSink(new FileTraceSink(path))`. The four per-chunk kinds in `DEFERRED_TRACE_KINDS` (`model.stream.raw`, `model.stream.delta`, `model.stream.reasoning` and `model.stream.tool_call_delta`) are queued without making the stream wait. Every other event waits until it and everything before it are written. A failed chunk write is kept for its run and rejects that run's next trace record, so the run still fails before any tool runs. It is cleared by the run's `run.finished` or `run.failed`, or by `flush(runId)`. Call `await sink.flush()` before the process exits, or the queued events are lost.

Added: `FileTraceSink.recordBatch(events)` writes several events under one hold of the file's lock, in one append. `DeferredTraceSink` uses it to write each queued batch.

Upgrade: nothing to change. No default sink uses the wrapper, and `OMEGA_TRACE_FILE` still selects a bare `FileTraceSink`, whose `record` behaves as before.
