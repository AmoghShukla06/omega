---
"@omega/cli": patch
---

Fixed: pressing Ctrl-C twice ends `omega chat` also while it starts and while it is busy. One press still never ends the chat, a first press more than 1.5 seconds old does not count, and pasted text is not a key press.
