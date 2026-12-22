---
"@omega/cli": patch
---

Fixed: `/rewind --files` and `/rewind --both` now say when restoring a file also removes a change this chat did not make, such as another chat window's edit of the same file or your own in an editor. The dry run, the approval card and the receipt name those files, and `--json` lists them as `outsideChanges`. The restore itself still puts whole files back; `/redo` brings the removed changes back.
