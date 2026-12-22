---
"@omega/memory": patch
---

Fixed: a memory store's `delete` reads its options once, when it is called. Before, the erase waited for its document pin and only then read the options, so a caller that changed the same options object while the delete waited (for example, reusing one object across deletes it did not await) could change which identity, actor, signal or lock timeout that delete used. The store's tenant check still decides first and reads each field as before, so a delete still reaches exactly the records that check allows, and a field that throws when read fails the delete only where the store uses it.
