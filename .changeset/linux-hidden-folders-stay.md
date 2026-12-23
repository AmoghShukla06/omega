---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Linux, the folders above the hidden credential stores in your home stay in place while a shell command runs, and a folder of your own that is closed is hidden as a whole. Ordinary writes in those folders work as before; renaming or removing such a folder fails. Where a store cannot be hidden, the command is refused and the error says how to open the folder. Where Landlock is off, the line at the start of `omega chat` and `omega doctor` now say so.
