---
"@omega/cli": patch
---

Fixed: full-screen chat (`omega chat --tui --fullscreen`) no longer holds back tools and answers in a large window on a busy machine. Every frame used to clear the terminal and write every cell again, and once a frame took longer than its slot, each step of a running tool waited for a whole frame: one search in a 250x60 window could take minutes and use a full core, and finished at once when the window was made smaller. The chat now rewrites only the rows that changed, and leaves at least three times as long as a frame took before it draws the next one, so a slow screen lowers the frame rate instead of the speed of the turn. The whole screen is repainted after a resize, after `/clear`, and at most every ten seconds while the screen is changing. Frames are paced the same way, and cost less, in the default (scrollback) mode too.

Fixed: full-screen chat no longer erases the terminal's scrollback, so what was in the terminal before the chat started is still there after it ends.

Fixed: a command or answer with tabs, joined emoji, vowel signs or control characters no longer runs past the right edge of the chat. A tab counted as nothing and moved the terminal by up to eight cells, so in full-screen chat one long line could wrap, shift the rows around it, and leave another row drawn over the command on an approval card. The chat now draws a tab as two spaces, lays text out with the most cells a terminal may give it, and writes every full-screen row to its own place, so a row that is still too wide is cut at the edge and moves no other. The full-screen chat also repaints when it is resumed after being stopped (`fg`).

Fixed: approval and directory trust cards are drawn at once, and their 600 ms guard against an accidental key now starts when the card is on the terminal, not when it is created. On a slow screen a card could take a grant before it was drawn. The guard starts again after a resize and when another card takes the first one's place.
