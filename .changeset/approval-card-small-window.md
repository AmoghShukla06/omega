---
"@omega/cli": patch
---

Fixed: an approval card in a small window (about 10 to 12 rows) keeps the risk line, the command or file, the choices and the key line on screen instead of losing its top, and it can be approved there. That also holds in full-screen mode while a turn is running: the rows of the running turn give way to the card. The full view (`v`) always shows at least one line of the request, never "lines 1–0". When a window is too small for even that, the card says to make it larger or press Esc to deny, and nothing can be approved until it fits. The small card always opens on deny.
