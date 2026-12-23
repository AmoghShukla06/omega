---
"@omega/cli": patch
---

Fixed: pressing Ctrl-C twice ends `omega chat` also while it starts and while it is busy. Once the chat has taken over the terminal, about a second after the start, one press never ends it. A first press more than 1.5 seconds old does not count, and pasted text is not a key press.
