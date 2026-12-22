---
"@omega/memory": patch
"@omega/studio": patch
---

Fixed: a change made by another process could be missed or undone. Turning memory dreaming off now always wins: another scheduler that shares the file can no longer turn it on again by saving an older copy, and it sees the switch even when the file is changed while it is being read. Two `omega dev` servers that set a model price at the same moment both keep their price. A memory erased by another process while the list of erased ids is being read is no longer missed until the next change.
