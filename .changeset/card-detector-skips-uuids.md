---
"@omega/memory": patch
"@omega/core": patch
---

Fixed: an id made from a UUID, such as a trace or run id, is no longer partly masked as a credit card number when its digits happen to pass the card check. This covers memory writes, guardrails, stored trajectories, the skill scan and the personal-data check of action certificates. Card numbers outside a UUID are still found.
