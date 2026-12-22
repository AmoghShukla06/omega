---
"@omega/cli": patch
---

Fixed: `omega code-worker` run without its provider key (for example `OPENAI_API_KEY`) is no longer reported as a crash in usage telemetry. The refusal ("Missing OPENAI_API_KEY. Set it, pass --api-key-env, or run with --provider echo for a local smoke test.") is an expected setup error; its message and exit code are unchanged.
