---
"@omega/cli": patch
---

Fixed: `/merge-task` no longer deletes a background task's checkout while part of its work is still only there. Any file edit during the merge turn counted as a full merge, even an edit of an unrelated file. The task's files are now compared with the workspace: the checkout is removed once every change is in, and until then the merge receipt and `/task` name the files that are not merged yet, so `/merge-task` can be run again for them while the chat stays open. Closing the full-screen chat still removes the checkouts of its tasks. A file whose changes conflict counts as merged once the merge turn's file tools changed it, in every permission mode, and not when only a shell command changed it or when the turn leaves it as it was; later merge turns keep that result, unless the change was taken back, as with `/rewind`; the receipt now counts `edit_file` edits too. A merge turn that edited only other files is recorded as `no_changes`.
