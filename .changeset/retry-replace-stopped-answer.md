---
"@omega/cli": patch
---

Fixed: `/retry --replace` asks your last message again when its answer was stopped before it had any text, instead of saying the answer cannot be replaced. The message is still saved once.
