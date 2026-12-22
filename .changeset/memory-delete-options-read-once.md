---
"@omega/memory": patch
---

Fixed: a memory store's `delete` reads its options once, when it is called. Before, the erase waited for its document pin and only then read the options, so a caller that changed the same options object while the delete waited (for example, reusing one object across deletes it did not await) could change which identity, actor, signal or lock timeout that delete used. Each field is now read the way the store's tenant check reads it, so a delete still reaches exactly the records that check allows.
