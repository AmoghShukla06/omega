---
"@omega/core": patch
---

Changed: when a society runs members side by side with a `workDirectory`, each member's copy of the work directory is now filled up to 8 files at a time. The snapshot at the start of a wave, and the merge's read of each copy after it, now also hash up to 8 files at a time. Copies are still made one after another and merged one at a time, so `copyMs` and `mergeMs` mean what they did, and the merge's results are unchanged. A work directory over `maxFiles` or `maxBytes` is now refused before any of its files is read, with the same message. If a copy fails, it is removed only after every file already started has finished.
