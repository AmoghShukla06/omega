---
"@omega/cli": patch
---

Changed: `omega chat` in a terminal (without `--json`) and `omega web` no longer send the context manager's metacognition (feeling-of-knowing) model call on a turn that shows trouble. The chat's monitor sets no `lowConfidence` threshold, so the answer could not change any decision, and each call held up the next request for up to 6 seconds. The manager keeps its estimate from recall coverage, as chat without a terminal already did. A `context.reviewed` trace event on these surfaces now reports `fokSource: "proxy"` and no `metacognitionTrigger`.
