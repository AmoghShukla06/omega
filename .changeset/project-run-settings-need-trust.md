---
"@omega/cli": patch
---

Security: a project's `.omega/chat.config.json` now sets how a run goes only in a directory you trust. This covers `maxRetries`, `firstByteTimeoutMs`, `streamIdleTimeoutMs`, `thinking`, `verifyMode`, `verifyGate` and `societyAuto`. In any other directory your own values apply, and a warning names the settings that were not used; a `maxRetries` that is not above yours still counts. `omega setup` and `/setup` keep the `maxRetries` the file has unless your answers set another. `omega features` lists the values in force, and says so when a value you save for the project needs that trust.

If a project of yours relies on these settings in a script, trust its directory once with `omega permissions trust-directory trusted`, or pass the flags.
