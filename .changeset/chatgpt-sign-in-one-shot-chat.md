---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: after signing in with ChatGPT, `omega chat "<question>"` answers again, also with `--json` and `--continue`. Every such turn stopped before it was sent, with "does not support provider-side maxOutputTokens", because Omega's own pacing put an output limit on a service that takes none. That service takes no limit on the length of an answer, so `--max-output-tokens` and `OMEGA_MAX_OUTPUT_TOKENS` have no effect there for now; a `maxOutputTokens` set in code is still refused.

Upgrade: nothing to do. A run with a `pidBudgetController` sends its pacing limit only to providers that do not declare `honorsMaxOutputTokens: false`.
