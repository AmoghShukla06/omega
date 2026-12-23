---
"@omega/core": minor
---

Added: `ToolMediaAdmissionLimits.evictToParts`, also accepted by the runtime's `toolMediaBudget` option, turns on batched eviction of `resultMediaRetention: "recent"` media such as screenshots. When new media does not fit, the oldest replaceable media leaves the model's view until at most `evictToParts` parts, and the same share of `maxEncodedBytes`, stay besides the new media. The earlier messages then change once per batch instead of before every request, so a provider's cached prompt prefix keeps matching between batches. With 16 parts and `evictToParts: 8`, a computer-use run keeps 9 to 16 screenshots in view instead of always 16. Left out, eviction is one at a time as before, and request bodies do not change. `toolMediaBudget` refuses an `evictToParts` that is not a whole number from 0 to `maxParts`.

<!-- api-compatible: @omega/core#ToolMediaAdmissionLimits - adds only the optional evictToParts field, in a second declaration that merges with the first; every existing limits object still compiles -->
<!-- api-compatible: @omega/core/framework#ToolMediaAdmissionLimits - adds only the optional evictToParts field, in a second declaration that merges with the first; every existing limits object still compiles -->
<!-- api-compatible: @omega/core/evolution#ToolMediaAdmissionLimits - adds only the optional evictToParts field, in a second declaration that merges with the first; every existing limits object still compiles -->
<!-- api-compatible: @omega/core/harness-os-managed-agents#ToolMediaAdmissionLimits - adds only the optional evictToParts field, in a second declaration that merges with the first; every existing limits object still compiles -->
