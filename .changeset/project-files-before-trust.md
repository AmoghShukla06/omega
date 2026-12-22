---
"@omega/cli": patch
---

Fixed: opening Omega in a folder you have not trusted, such as a fresh clone, no longer changes the files that came with it. Before, `.omega/chat.config.json` got a version stamp and a clear-text `.omega/memory.json` or `.omega/chat-memory.json` was encrypted with this machine's key before you answered the trust question. Both now wait until you trust the folder, and until then Omega says that the memory is not used and why.

A memory file that git tracks is never encrypted on its own, because nobody else who pulls it could read it. Run once with `OMEGA_MEMORY_FILE_ENCRYPTION=true` to encrypt it anyway. A new install no longer prints "Upgraded local user data".
