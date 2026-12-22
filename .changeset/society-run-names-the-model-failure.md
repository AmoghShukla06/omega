---
"@omega/cli": patch
---

Fixed: `omega society run` now says why no member answered when the model calls fail. The report names the host that could not be reached, or the provider's own message for a refused key, an unknown model or a rate limit, with the fix. With `--json` this is a new `error` field, and `terminatedBy` and `result` say the same. Before, the run ended with `terminatedBy: "failed"` and an empty result, or with the advice to ask again or narrow the task.
