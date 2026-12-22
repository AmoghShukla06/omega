---
"@omega/cli": patch
---

Fixed: `omega serve` warns on standard error when group or others can read its `--token-file`, with the file's mode and the `chmod 600` command that fixes it. It used to start without a word, while `omega serve token` and `omega doctor --server` reported the same file. The server still starts, and a file that holds only the token's digest gets no warning.
