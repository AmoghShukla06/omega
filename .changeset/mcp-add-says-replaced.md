---
"@omega/cli": patch
---

Fixed: `omega mcp add`, `connect` and `add-json` say when they replace a server that has the same name. The message shows the earlier address or command with credentials masked, the settings that are no longer set, and that a disabled server is enabled again. When the same server is added again, it says that the other settings are kept, and that a disabled server is still disabled. `connect --json` has the same facts in a new `replaced` field. Before, the earlier entry changed without a word.
