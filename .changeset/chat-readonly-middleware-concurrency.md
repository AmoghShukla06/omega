---
"@omega/core": minor
"@omega/cli": patch
---

Added: `RuntimeMiddleware.editsArguments` lets a middleware declare that its `beforeTool` and `wrapToolCall` hooks leave a call alone, so with `approvalRequired` set, read-only calls can run together again. `omega chat` runs independent reads together when the workspace has no hooks on tool calls.

Upgrade: nothing to change. A middleware that does not set `editsArguments` keeps every call running alone, in order, as before. When calls run together, one that a hook edits after declaring it would not is refused.
