---
"@omega/cli": patch
---

Fixed: full-screen chat (`omega chat --tui --fullscreen`) no longer holds back tools and answers in a large window on a busy machine. Every frame used to clear the terminal and write every cell again, and once a frame took longer than its slot, each step of a running tool waited for a whole frame: one search in a 250x60 window could take minutes and use a full core, and finished at once when the window was made smaller. The chat now rewrites only the rows that changed, and leaves at least three times as long as a frame took before it draws the next one, so a slow screen lowers the frame rate instead of the speed of the turn. The whole screen is repainted after a resize, after `/clear`, and at most every ten seconds while the screen is changing. Frames are paced the same way, and cost less, in the default (scrollback) mode too.

Fixed: full-screen chat no longer erases the terminal's scrollback, so what was in the terminal before the chat started is still there after it ends.
