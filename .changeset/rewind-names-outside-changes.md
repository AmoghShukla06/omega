---
"@omega/cli": patch
---

Fixed: `/rewind --files` and `/rewind --both` now say when restoring a file also removes a change this chat did not make, such as another chat window's edit of the same file or your own in an editor. The dry run, the approval card and the receipt name those files, and `--json` lists them as `outsideChanges`. A change that a shell command of this chat may have made is not named. The restore itself still puts whole files back; `/redo` brings the removed changes back, now in full-screen chat too, where it did nothing after a `/rewind`.
