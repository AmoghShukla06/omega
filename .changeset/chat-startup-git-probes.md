---
"@omega/cli": patch
---

Fixed: the full-screen chat no longer freezes for 100 to 500 ms in its first seconds while it looks up the Git root and branch. The lookups run in the background with a one-second limit.
