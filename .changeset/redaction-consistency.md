---
"@omega/core": minor
"@omega/memory": patch
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: secrets are masked by one shared set of rules on every surface that sends or shares run content (trace export, A2A output, trajectories, run shares, TrajectDB records, hook input, notifications and crash telemetry), including values nested under sensitive field names, name/value pairs and JSON held as text. The model-bound tool-result screen keeps tool output byte for byte apart from secret-shaped spans.
