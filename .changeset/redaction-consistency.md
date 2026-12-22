---
"@omega/core": minor
"@omega/memory": patch
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: secrets are masked by one shared set of rules on every surface that sends or shares run content (trace export, A2A output, trajectories, run shares, TrajectDB records, hook input, notifications and crash telemetry), including values nested under sensitive field names, name/value pairs and JSON held as text. The model-bound tool-result screen keeps tool output byte for byte apart from secret-shaped spans.

Upgrade: nothing to change. Redacted output keeps its shape, and more values now read `[redacted]`. Environment variables are judged by the same name rule, so the values of variables such as `DB_PASS`, `MYSQL_PWD` and `APP_KEY` are masked wherever output shows them, and a shell session no longer carries them from one command to the next.
