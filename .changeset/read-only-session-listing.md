---
"@omega/cli": patch
---

Fixed: looking at saved chat sessions no longer writes to the folder. Tab completion for `omega chat --continue`, the `--continue` lookup, the resume picker, the restored todo panel and project archive export now read the session store without creating `.omega/chat-sessions.v2`, taking its lock or migrating an old store. A folder with no saved sessions reads as empty and stays untouched, and a deleted folder is no longer re-created.
