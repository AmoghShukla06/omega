---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sandbox command is now refused when a word of it is a quoted file pattern (`*`, `?`, `[ab]`, `{a,b}`) that can match a protected name, such as `find . -name '.env*'`, `rg KEY -g '**/.env'` or `git grep KEY -- '.env.l*'`. A pattern that starts with a wildcard, such as `'*env*'`, makes the line one that cannot be checked, so an approval gate asks. A pattern that fits other files as well, such as `'*'`, `'*.local'` or `'*.test.*'`, is neither refused nor asked about, and `.git*` is not refused. A pattern that leaves files out is still allowed (`--exclude='.env*'`, `-g '!.env*'`, `find . -not -name '.env*'`, `find . -name '.env*' -prune -o -print`), but a `find` expression only when it is sure to leave them out. This applies to `antiLeak.forbiddenPaths` and `antiLeak.forbiddenNames`, and to the shell of `omega chat` and `omega web`.

Upgrade: nothing to change for `@omega/core` users. To list other files whose names start the same way, name them, as in `find . -name '.env.example'`.
