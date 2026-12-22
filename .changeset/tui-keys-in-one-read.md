---
"@omega/cli": patch
---

Fixed: in the full-screen chat, keys that reach the terminal in one read now each count. A held Backspace, fast typing over SSH or tmux, or two quick Ctrl-C presses arrive together, and Omega dropped the whole group: deleted text stayed in the draft and could be sent, letters after a Backspace were lost, and the second Ctrl-C did not exit. An Enter that shares a read with other keys still never answers an approval card.
