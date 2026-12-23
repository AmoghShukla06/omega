---
"@omega/core": patch
"@future-agi/omega": patch
---

Fixed: after signing in with ChatGPT, `omega chat "<question>"`, piped input and `--json` answer again. Every such turn stopped before it was sent, with "does not support provider-side maxOutputTokens", because Omega's own pacing put an output limit on a service that takes none. An output limit you set yourself is still refused there.

Upgrade: nothing to do. A run with a `pidBudgetController` sends its pacing limit only to providers that do not declare `honorsMaxOutputTokens: false`.
