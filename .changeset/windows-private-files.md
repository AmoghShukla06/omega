---
"@omega/cli": patch
---

Fixed: on Windows, Omega no longer refuses its own private files because of POSIX permission bits, which Windows does not have. This affected the stored provider keys that setup reads, the project key of `omega dev`, profile token files, and the header file of `omega trace ship`. On macOS and Linux these files must still be readable by their owner only.
