---
"@omega/cli": patch
---

Fixed: the memory docs now say what a search does when the embedder throws: that search drops the embedding leg and ranks with the other legs instead of failing. The memory selection example now expects the 4096-token default reply ceiling, and source citations that pointed at moved code in the tutorials, concepts, troubleshooting, connector catalog, channel and gateway pages now point at the lines they describe.
