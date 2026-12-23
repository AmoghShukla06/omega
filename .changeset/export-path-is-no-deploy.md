---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a line that adds a folder to `PATH`, such as `export PATH=$PATH:/snap/bin && git status`, no longer asks as if it changed a deployment. The same holds for any `export`, `readonly` or `declare` that keeps the variable's old value.

Upgrade: nothing to change for `@omega/core` users.
