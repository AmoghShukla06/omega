---
"@omega/cli": patch
---

Fixed: `omega providers add --project` confirms exactly the entry it wrote. When the project's file holds another entry by then, the command says so (`"confirmed": false` with `--json`), and Omega asks about that entry in chat.
