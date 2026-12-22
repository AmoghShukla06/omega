---
"@omega/cli": patch
---

Fixed: `omega mcp add`, `connect` and `add-json` say when they replace a server that has the same name. The message shows the earlier address or command with credentials masked, the settings that are no longer set, and that a disabled server is enabled again. `connect --json` has the same facts in a new `replaced` field. Before, the earlier entry was replaced without a word.
