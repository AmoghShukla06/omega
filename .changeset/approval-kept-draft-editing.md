---
"@omega/cli": patch
---

Fixed: while an approval card or the folder trust card keeps the message you were writing, the keys that edit it now count as typing at the card: Backspace, Home, End, Ctrl- or Alt-arrows, a new line (Shift-Enter or Alt-Enter), and every Ctrl chord except Ctrl-C and Ctrl-O, so undo, redo and paste too. Before, such a key did nothing there and the Enter that followed it could approve and run the command. That Enter is now refused with a note, and the highlight goes back to deny unless you had moved it; press an arrow key once to give the card the keys. The kept message itself is not edited until the card closes.
