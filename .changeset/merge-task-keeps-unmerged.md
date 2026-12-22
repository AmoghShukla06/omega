---
"@omega/cli": patch
---

Fixed: `/merge-task` no longer deletes a background task's checkout while part of its work is still only there. Any file edit during the merge turn counted as a full merge, even an edit of an unrelated file. The task's files are now compared with the workspace: the checkout is removed once every change is in, and until then the merge receipt and `/task` name the files that are not merged yet, so `/merge-task` can be run again for them while the chat stays open. Closing the full-screen chat still removes the checkouts of its tasks. A merge turn that edited only other files is recorded as `no_changes`.
