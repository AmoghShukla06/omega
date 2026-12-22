---
"@omega/cli": patch
---

Fixed: `omega chat --trust-directory` with a value it cannot read (`trust`, `maybe`, or two different values) now stops with exit code 2 before any model call. It used to print the error, run the prompt anyway with the folder's current trust, and exit 0.
