---
"@omega/cli": patch
---

Fixed: `omega chat` keeps text that arrives together with a Ctrl-C. The Ctrl-C counts as one press and the text goes to the draft. An Enter read with it sends nothing, and on an open card or list the text does nothing. The terminal stays in raw mode while the full chat replaces the start screen.
