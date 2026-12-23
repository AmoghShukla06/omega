---
"@omega/cli": patch
---

Fixed: `tokenParameter` and `fast` for a provider you defined yourself come only from your own `models.json`, also for a single model. A project's entry for one of its models may set the other capabilities, and `omega providers list` says what was not used.
