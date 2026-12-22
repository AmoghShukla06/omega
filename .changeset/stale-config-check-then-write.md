---
"@omega/memory": patch
"@omega/studio": patch
---

Fixed: a change made by another process could be missed or undone. Turning memory dreaming off is no longer undone by another scheduler that shares the file and saves an older copy, and a scheduler sees the switch also when the file changes while it is being read, or when the file's cron is not valid. The scheduler that turns dreaming off stops at once, and stays off when the file cannot be saved. Two `omega dev` servers that set a model price at the same moment both keep their price. A memory erased by another process while the list of erased ids is being read is no longer missed until the next change.
