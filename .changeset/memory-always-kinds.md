---
"@omega/memory": minor
"@omega/core": minor
---

Added: `MemoryPolicy.alwaysKinds`, the record kinds admitted into every context pack without keyword overlap, for standing procedures and other small rules that should stay visible on unrelated turns. Tenant, expiry and admission gates still apply. At most 8 such records join a pack, the newest first, and they are added on top of the ranked recall's entry limit (`topK`), so they never push out a record that answers the query. The pack's token budget still applies.
