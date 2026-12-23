---
"@omega/cli": patch
---

Fixed: two big pastes of the same size in one chat no longer share a `[pasted N lines — sent in full]` token. The second one becomes `#2`, so Enter sends the text you just pasted, and Up or Ctrl-Shift-Z brings back each paste with its own text.
