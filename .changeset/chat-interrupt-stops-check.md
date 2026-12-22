---
"@omega/cli": patch
---

Fixed: Esc and Ctrl-C in `omega chat` now also stop the independent check of an answer. Its model call used to keep running, and could be billed, after the turn was interrupted.
