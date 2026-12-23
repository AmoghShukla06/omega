---
"@omega/cli": patch
---

Fixed: When the window was resized while the chat was stopped, `fg` drew the chat at its old size until the next key, and the first key on an open approval card was refused. The chat now takes the new size as soon as it is back.
