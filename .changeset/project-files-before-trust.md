---
"@omega/cli": patch
---

Fixed: opening Omega in a folder you have not trusted, such as a fresh clone, no longer upgrades the files that came with it. Before, `.omega/chat.config.json` got a version stamp, a committed early `.omega/.gitignore` was rewritten, and a clear-text `.omega/memory.json` or `.omega/chat-memory.json` was encrypted with this machine's key before you answered the trust question. These now wait until you trust the folder.

A clear-text memory file that git tracks is not encrypted in a trusted folder either, because nobody else who pulls it could read it. Omega reads it and saves nothing new in it. `omega run`, `omega serve` and the other commands that take `--memory-store`, `omega memory`, and a one-shot `omega chat --memory-store` read such a file before trust too. Each command says in one line on stderr what it does with the file and how to change that. Run `omega memory list` once with `OMEGA_MEMORY_FILE_ENCRYPTION=true` to encrypt it anyway. A new install no longer prints "Upgraded local user data".
