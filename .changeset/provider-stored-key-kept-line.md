---
"@omega/cli": patch
---

Fixed: `omega providers remove` and `omega providers add --replace` delete the key stored for your own provider even when a project's `.omega/models.json` in the folder names it; a project's file has no say in that. When a stored key is kept, the line names the account and says why: your own provider uses it, or whether the other `models.json` it was stored for still does. The command that deletes the key is shown only when nothing is known to use it, and not when one of those files could not be read.
