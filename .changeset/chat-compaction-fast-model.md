---
"@omega/cli": minor
---

Added: `compaction.fastModel` in `models.json` names a second model of the active provider that writes `/compact` and automatic compaction summaries. The answer model does not change, and the receipt names the summary model and what its call cost. The managed model policy (`models.allowlist`, `models.denylist`, and settings that failed closed) decides on this model as it does for `/model`. When the policy refuses it, its window is too small, its call fails or it returns no complete summary, the active model writes the summary once and the receipt says why. After a stop, a spent budget or a refused held secret no second model is asked. Under `--max-budget-usd` summaries stay on the active model.
Fixed: choosing a provider during first-run setup now applies the managed model policy, as `/model` does.
