---
"@omega/cli": patch
---

Fixed: in a small window, down to nine rows, the directory trust card keeps its title, the folder's name and the line about the risk on the screen, together with both choices. When Remember, the open preview, typed text or a warning needs one of those rows, the line about the risk or the title can give way, and `trust this directory` cannot be chosen until they fit again. The card's own row of keys is left out first, since the footer shows the keys too, then the line about what the answer covers, and then the "Remember" row while it is off.
