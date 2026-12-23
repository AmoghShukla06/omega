---
"@omega/cli": patch
---

Fixed: `/task` and `/merge-task` no longer point at a background task's checkout that is gone. The merge turn is told that only the recorded diff is left, and whether that diff is incomplete, instead of being sent to a missing folder and branch. When the task's whole change was saved as a recovery patch, `/merge-task` prints where it is, and the merge turn is told to name it for the files the recorded diff leaves out. `/task` and `/tasks` stop offering `/merge-task` once everything is merged. Merge receipts recorded after a chat is resumed no longer repeat an earlier receipt's id.
