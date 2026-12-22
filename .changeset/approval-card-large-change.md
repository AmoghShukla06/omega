---
"@omega/cli": patch
---

Fixed: the approval card of a large change (thousands of lines, or one very long line) no longer keeps a CPU core busy while it waits, and answers each key at once instead of after seconds. The change is laid out once and reused while the card is open.
