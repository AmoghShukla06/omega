---
"@omega/cli": patch
---

Fixed: in chat, an Alt chord pressed on the trust card in a terminal that sends Alt+key as Esc then the key no longer closes the card as "decide later" and leaves the letter in the composer. The card types nothing and stays open, and the next Enter is refused until an arrow or Tab, as after typing. Such a terminal sends a real Esc pressed just before a key the same way when both arrive in one read, so that Esc no longer closes the card either; press Esc again to decide later.
