---
"@omega/cli": patch
---

Fixed: while an approval card or the folder trust card keeps the message you were writing, Backspace and the other editing keys now count as typing at the card. Before, Backspace did nothing there and the Enter that followed it could approve and run the command. That Enter is now refused with a note, and the highlight goes back to deny unless you had moved it; press an arrow key once to give the card the keys. The kept message itself is not edited until the card closes.
