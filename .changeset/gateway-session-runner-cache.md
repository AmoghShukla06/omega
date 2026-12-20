---
"@omega/cli": patch
---

Fixed: gateway session runners are now bounded. A runner idle for 30 minutes is evicted, and at most 64 stay resident (least recently used first). Each evicted conversation resumes from its durable transcript.
