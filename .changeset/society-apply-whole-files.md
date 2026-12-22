---
"@omega/core": patch
"@omega/cli": patch
---
Fixed: bringing a society member's file into the work directory no longer damages the file it replaces. The new version is now written under a temporary name in the same folder, checked against the version that was read, and renamed into place. Before, it was copied straight over the file, so a full disk left the file cut off or empty. This covers the merge after each wave, and the files `omega society run --member-copies` and `omega chat` apply after your approval.
A path that cannot be applied is now reported with its own reason, such as `no space left on device` or `permission denied`. Before, the status line said it had changed in your tree.
Upgrade: nothing to change. A file is now replaced by a new one, so a hard link to the old file keeps the old content, and replacing a file needs write access to its folder.
