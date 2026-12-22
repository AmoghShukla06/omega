---
"@omega/cli": patch
---

Changed: the first-run directory trust card is now a two-choice confirmation with a read-only preview shortcut. After you type at the card, the card and the footer both say that Enter is paused and that your text is kept for your next message; the first arrow key or Tab only unlocks Enter, and Backspace edits the kept text. "Remember" pressed right after `p` never saves a trusted folder until Space is pressed again, and an Enter that is pressed twice or held on the card does not send the kept text.

Fixed: a message sent while `omega chat` is still starting is no longer lost; it runs once the session is ready.
