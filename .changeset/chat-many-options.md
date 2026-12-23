---
"@omega/cli": patch
---

Fixed: `omega chat` no longer stops responding after a command with many options, such as `node` or `bash` followed by about 25 `--flag` words. Each further option doubled the time chat needed to decide whether the command was a test run; it now takes milliseconds.
