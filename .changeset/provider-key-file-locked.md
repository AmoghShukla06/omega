---
"@omega/cli": patch
---

Fixed: when the file with the stored keys is locked or damaged, `omega providers remove` says that the key of the removed provider is still stored, names the account and exits 1. `omega providers add --replace` says the same about the key it replaced. With `--json`, both report it as `keptCredential` and `credentialError`.
