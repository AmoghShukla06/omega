---
"@omega/cli": patch
---

Fixed: `omega mcp add`, `connect` and `add-json` refuse an entry that cannot work, and name the field: an address that is not `http://`, `https://`, `ws://` or `wss://`, an `--env` or `--header` without `KEY=`, an empty command, and an `add-json` field, such as `args`, `env`, `headers` or `trusted`, of the wrong type. Before, the entry was saved, or the malformed part was dropped, and both were reported as a success. A command that is not installed is still saved, now with a note. `/mcp add` checks the address too.
