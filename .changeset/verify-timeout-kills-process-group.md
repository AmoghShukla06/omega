---
"@omega/cli": patch
---

Fixed: a verify check that times out now stops every process its command started, not only the shell, and each executed check reports a `pass`, `fail` or `timeout` status.
