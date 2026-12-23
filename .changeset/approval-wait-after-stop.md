---
"@omega/cli": patch
---

Fixed: When the chat was stopped from another terminal while an approval or trust card was open, a key pressed right after it came back could answer the card at once. The card now has to be on screen for its short wait again, as it already did after Ctrl-Z and `fg`.
