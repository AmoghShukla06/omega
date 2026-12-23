---
"@omega/core": patch
"@omega/cli": patch
"@omega/memory": patch
"@omega/gateway": patch
"@omega/agent-harness": patch
"@omega/agent-server": patch
"@omega/browser-tools-provider": patch
---

Fixed: reading very long texts is faster. Long model replies, documents, messages, pages taken into memory and texts whose secrets are masked are now read once from start to end, so the time grows in step with their length. What is read from them, and what is masked, stays the same.

Upgrade: nothing to change. No export or option of `@omega/core` changes.
