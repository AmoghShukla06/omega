---
"@omega/core": minor
"@omega/cli": patch
---
Fixed: bringing a society member's file into the work directory no longer damages the file it replaces. The new version is now written under a temporary name in the same folder, checked against the version that was read, and renamed into place. Before, it was copied straight over the file, so a full disk left the file cut off or empty. This covers the merge after each wave, and the files `omega society run --member-copies` and `omega chat` apply after your approval.
A path that cannot be applied is now reported with its own reason, such as `no space left on device` or `permission denied`. Before, the status line said it had changed in your tree.
A run's copies are removed after the apply also when a member left a read-only folder in one. A folder that still cannot be removed is named in the status line; before, the run said that nothing was applied.
Added: `mergeSocietyWorkDirectoryCopies` takes `expected` on a copy, the snapshot of what was shown for approval, and does not merge a copy that holds anything else. With `dryRun` it changes nothing and returns what a merge would bring in, hold back and fail on.
Upgrade: nothing to change. A file is now replaced by a new one, so a hard link to the old file keeps the old content, and replacing a file needs write access to its folder.
