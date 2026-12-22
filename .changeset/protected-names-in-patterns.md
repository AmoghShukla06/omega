---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sandbox command is now refused when a word of it is a quoted file pattern (`*`, `?`, `[ab]`, `{a,b}`) that can match a protected name, such as `find . -name '.env*' -exec cat {} +`, `rg KEY -g '**/.env'` or `git grep KEY -- '.env.l*'`. A pattern that starts with a wildcard, such as `'*env*'`, makes the line one that cannot be checked, so an approval gate asks. A pattern that fits other files as well, such as `'*'`, `'*.local'` or `'*.test.*'`, is neither refused nor asked about, so `find . -name '*.local' -exec cat {} +` still runs; and `.git*` is not refused. A pattern that leaves files out is still allowed (`--exclude='.env*'`, `-g '!.env*'`, `find . -not -name '.env*'`, `find . -name '.env*' -prune -o -print`), but a `find` expression only when it is sure to leave them out. This applies to `antiLeak.forbiddenPaths` and `antiLeak.forbiddenNames`, and to the shell of `omega chat` and `omega web`.

A pattern that is only text runs as before: what `echo` prints (`echo '.env*' >> .gitignore`) and what `grep`, `rg` and `git grep` search for. A command that only lists names, such as `find . -name '.env*'` or `git ls-files '.env*'`, asks; so do `git log --oneline -- '.env*'` and `git diff --name-only -- '.env*'`. With an option that prints content, such as `git log -p`, and for a plain `git diff -- '.env*'` it is refused. A command that loads a protected file into a program's environment without showing it (`node --env-file=.env.local app.js`, `docker run --env-file .env.local IMAGE`, `docker compose --env-file`, `bun --env-file`, `dotenv -e FILE --`) asks as well. The question names the file, full access runs such a command without one, and a refusal says what to do instead.

Upgrade: nothing to change for `@omega/core` users. To list other files whose names start the same way, name them, as in `find . -name '.env.example'`.
