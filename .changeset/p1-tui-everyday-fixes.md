---
"@omega/cli": minor
"@omega/core": patch
---

Fixed: everyday problems in the `omega chat` TUI and CLI.

- A certificate-verification failure (for example a corporate root CA) no longer retries in a loop. Chat shows a setup card that names the system trust store and `NODE_EXTRA_CA_CERTS`, at startup and during a turn.
- Stopping a shell turn also stops descendants that detached with `setsid`, so no child keeps running or holding a port.
- A render crash in the TUI reloads the screen once and shows "reloaded after render error" instead of exiting. A second crash still exits as before.
- On native Windows, Ctrl-V and `/paste` now read text from the system clipboard.
- A background bundle update waits for running chat sessions on the same install to finish, so a live session is not left loading code from a replaced bundle.
- Opening an existing SQLite memory database runs its schema migrations in one transaction. Any migration error rolls back and fails the open, leaving the file unchanged, instead of failing later on the first write.

Added: `omega gateway unpair <platform> <platform-user-id>` revokes one linked gateway user.

Added: remote TUI approval and tool cards show which workspace host will run the action ("on remote workspace <origin>").

Added: `omega project export <archive>` and `omega project import <archive>` move chat sessions, background task records and safe chat settings to another workspace. Credentials, connectors, skills and memory are never included.
