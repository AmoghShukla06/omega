---
"@omega/cli": patch
---

Fixed: `omega providers remove` and `omega providers add --replace` delete the key stored for your own provider even when a project's `.omega/models.json` in the folder names it; a project's file has no say in that. When a stored key is kept, the line names the account and says why, with the command that deletes it unless your own provider still uses it or your own file could not be read.
