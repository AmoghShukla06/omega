---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sandbox command is now refused when a quoted pattern in it starts with a protected name, such as `find . -name '.env*'` or `rg KEY -g '.env*'`. A pattern that leaves files out (`-not -name '.env*'`, `--exclude='.env*'`, `-g '!.env*'`) and `.git*` are still allowed. This applies to `antiLeak.forbiddenPaths` and `antiLeak.forbiddenNames`, and to the shell of `omega chat` and `omega web`.

Upgrade: nothing to change for `@omega/core` users. To list other files whose names start the same way, name them, as in `find . -name '.env.example'`.
