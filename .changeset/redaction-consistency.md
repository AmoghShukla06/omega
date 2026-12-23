---
"@omega/core": minor
"@omega/memory": patch
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Fixed: secrets are masked by one shared set of rules on every surface that sends or shares run content (trace export, A2A output, trajectories, run shares, TrajectDB records, hook input, notifications and crash telemetry), including values nested under sensitive field names, name/value pairs and JSON held as text. A credential in a header or a URL is masked to the end of its word, quotes included. A value in quotes is masked up to its closing quote. In JSON held as text, each line of a string is read as it would be on its own. A name that starts the line below a masked value stays readable. The rules a surface has of its own read the same text as the shared rules, and a document with masked values still parses, with its escapes spelled as they were. The exception scrubbers of Studio UI and VS Code read a bounded part of a long text. The model-bound tool-result screen keeps tool output byte for byte apart from secret-shaped spans and scalars under a name that says it holds a secret, such as `apiKey`, `password`, `token` or `privateKey`: an issue's `key` or a test run's `pass` stays readable.

Upgrade: nothing to change. Redacted output keeps its shape, and more values now read `[redacted]`. Environment variables are judged by the same name rule, so the values of variables such as `DB_PASS`, `MYSQL_PWD` and `APP_KEY` are masked wherever output shows them, and a shell session no longer carries them from one command to the next.
