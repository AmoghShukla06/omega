---
"@omega/cli": patch
---

Changed: in the full-screen `omega chat` terminal, Ctrl-Z suspends Omega to the shell like other terminal programs, and `fg` brings it back with the screen redrawn. Composer undo is Ctrl-Shift-Z; Ctrl-_ still redoes.

Upgrade: if you pressed Ctrl-Z to undo a draft edit, press Ctrl-Shift-Z instead. It needs a terminal that reports Shift with Ctrl (the kitty keyboard protocol or xterm modifyOtherKeys); where both chords send the same byte, Ctrl-Shift-Z suspends too. Where Omega cannot suspend (Windows, or output that is not a terminal), Ctrl-Z leaves the draft as it is.
