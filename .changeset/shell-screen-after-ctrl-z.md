---
"@omega/cli": patch
---

Fixed: Pressing Ctrl-Z in full-screen chat while Omega was working could leave part of the chat on the shell's screen. Nothing is drawn now until `fg` brings the chat back, so the shell's screen stays as it was.
