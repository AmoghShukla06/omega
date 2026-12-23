---
"@omega/agent-server": minor
"@omega/studio": patch
---

Added: `startAgentServer` takes `projectMemory`, the store of `projectMemoryStorePath` already open, for a caller that opens the file another way. Without it the server opens the file as before. When that store is one Omega only reads, `POST /studio/v1/memory/erase` answers that nothing was erased.
