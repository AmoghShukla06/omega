---
"@omega/memory": minor
"@omega/cli": patch
---

Fixed: consolidation receipts and rollback results, temporal decisions, the FAISS sidecar, the file-system media vault and the embedded graph database now keep to the directory they were opened in, as record stores and event logs do. When that directory is moved or replaced while a process has the store open, its reads, saves and erasures no longer reach the files of the directory that took its place. They are refused with `MEM_STORE_FILE_REFUSED` until the store is opened again.

The media vault no longer serves, lists, changes or erases an artifact whose metadata names another tenant. When such an artifact, or one whose metadata cannot be read, may belong to the records being erased, `eraseForRecords` names it in `unerasedArtifactRefs`, `verifiablyEraseMultimodalMemory` returns `allVerified: false`, and `omega memory multimodal erase` lists it and exits with 1. A save to a record store releases only its own turn on the file, never one another process holds, and a finished save is no longer reported as failed because its turn was already gone. A delete from an in-memory graph database (`:memory:`) keeps the other records; before, it left the store without its tables. It cannot remove the deleted bytes from memory, and `physicalErasureResidual()` says so.

A store or event log also stays within its limit of 64 directories held open when many of its writes fail.
