---
"@omega/core": patch
---

Changed: OTLP and Future AGI span mapping groups a trace's events by run and pairs each model, tool and retriever call with its end in one pass, instead of copying the run's event list on every event and scanning the trace for every call. Encoding a 10,000-event trace takes about half the time it did, and less when the trace has many tool calls. Span output, order and errors are unchanged.
