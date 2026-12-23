---
"@omega/cli": patch
---

Fixed: After Ctrl-Z, the shell shows its cursor. After `fg`, the chat gets each key as it is typed again, not a line at a time, and the terminal's cursor is back in the draft at once. In full-screen chat that cursor is now on the draft's own row, not on the row above it.

Fixed: On approval and trust cards, a word that is wider than the card, such as a long path or a line of symbols, starts right after the word before it and no longer on a row of its own. More of a long command fits on the card.
