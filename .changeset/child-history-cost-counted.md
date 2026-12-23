---
"@omega/core": patch
---

Fixed: the core test that a child workflow's checkpoint history costs work in proportion to its checkpoints now counts that work instead of timing it, so a busy machine no longer fails it. For each built-in child checkpoint store it counts how often a checkpoint is handed over, how often its id is read, and how many bytes the store reads and writes, and checks that none of them is higher for each checkpoint of a history of 200 than of one of 50. No runtime behaviour changes.

Upgrade: nothing to do. The published package is unchanged.
