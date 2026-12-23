---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when the Linux sandbox refuses a command because its search for host sockets could not be completed, the error names the directory that stopped the search and says why. Before, it blamed the entry limit even when the cause was a directory your user cannot list.
