---
"@omega/cli": patch
---

Fixed: when the files of the last turn are already as they were before it, for example because you deleted the file it made, `/undo` says so and changes nothing. With full access it undid an older turn before and called it the last one. A file that `/undo` left alone can be tried again, `/undo` no longer stops for good at a turn that it already undid, and `/redo` puts the changes to one file back in the order they were made.
