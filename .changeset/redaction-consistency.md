---
"@omega/core": minor
"@omega/memory": patch
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/cli": patch
---

Security: secrets are masked by one set of rules on every surface that sends or shares run content: Future AGI and OTLP trace export, `omega a2a --json`, ATIF trajectories, run shares, `/share` pages, TrajectDB records, lifecycle hook input, notifications and crash and exception telemetry. Below a secret field name every string is masked at any depth (`apiKeys: [...]`, `token: { value }`), while fields that describe a credential stay readable (an A2A `securitySchemes.apiKey: { type, name, in }`). A name/value pair held as data (`[{ name: "DB_PASSWORD", value }]`, a `["X-Api-Key", value]` header item) masks its value. JSON held as text is masked by key, including NDJSON lines and JSON after a short prefix, before any cut, and JSON too deeply nested to walk is withheld instead of sent as it was. The model-bound tool-result screen keeps JSON text a tool printed byte for byte (it masks secret-shaped spans only), so the model can still edit a file it read by exact match.

Fixed: the field-name rule now counts `passwd`, `pwd`, a `pass` or `pw` last word (`DB_PASS`), `auth`, `bearer`, `credential`, names ending in `authorization`, `cookie(s)` or `keydata`, dotted names (`stripe.api.key`), and a `key` owned by a credential word or an upper-case env name ending `_KEY` (`OMEGA_STORE_KEY`); the shell's `PWD` and `OLDPWD` stay readable. The free-text rules also mask PGP private-key armor, base64-wrapped private keys, `Cookie:`/`Set-Cookie:` lines, `Authorization:` with any scheme, signed URL signatures, webhook and bot URL tokens, and the credential flags of `curl -u`, `mysql -p`, `sshpass -p` and `redis-cli -a`. Telemetry scrubbers match prefixed and JSON-quoted names, and a run share withholds header, cookie and env containers under any name (`requestHeaders`, `envVars`).

Added: `redactSecretsInJsonText`, the JSON-aware text pass, with `UNWALKABLE_JSON_MARKER`, what it puts in place of JSON too deeply nested to walk, and `secretPairName`, the shared name/value pair rule, are exported from `@omega/core`, and `redactTelemetrySecrets`, the secret pass every Node telemetry scrubber runs first, from `@omega/core/oss-telemetry`.

Upgrade: nothing to change. Redacted output keeps its shape; more values now read `[redacted]`, and a finite number under a token-count name (`maxTokens`, `input_tokens`) is kept as usage. Because environment variables are judged by the same name rule, the values of variables such as `DB_PASS`, `MYSQL_PWD`, `APP_KEY` and `OMEGA_STORE_KEY` are now masked wherever output shows them, and a shell session no longer carries them from one command to the next, as it already did not for `*_PASSWORD` and `*_TOKEN`.
