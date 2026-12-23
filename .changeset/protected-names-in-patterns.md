---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sandbox command is now refused when a program that looks up files by pattern (`find`, `fd`, `grep`, `rg`, `git`, `tar`, `rsync`, `zip`) gets a quoted pattern (`*`, `?`, `[ab]`, `{a,b}`) that can match a protected name, such as `find . -name '.env*' -exec cat {} +`, `rg KEY -g '**/.env'` or `git grep KEY -- '.env.l*'`. A pattern that starts with a wildcard, such as `'*env*'`, makes the line one that cannot be checked, so an approval gate asks. It also asks when any other program gets either kind, unless that program is known not to look up files by it: `sed`, `awk`, `perl -ne`, `jest`, `vitest`, `pytest`, `go test`, `redis-cli`, and the filters of `npm`, `pnpm`, `yarn` and `docker`. A pattern that fits other files as well, such as `'*'`, `'*.local'` or `'*.test.*'`, is not checked, and `.git*` is not refused. A pattern that leaves files out is still allowed (`--exclude='.env*'`, `-g '!.env*'`, `find . -not -name '.env*'`, `find . -name '.env*' -prune -o -print`), but a `find` expression only when it is sure to leave them out. This applies to `antiLeak.forbiddenPaths` and `antiLeak.forbiddenNames`, and to the shell of `omega chat` and `omega web`.

A pattern that is only text runs as before: what `echo` prints (`echo '.env*' >> .gitignore`) and what `grep`, `rg` and `git grep` search for. A command that only lists names, such as `find . -name '.env*'` or `git ls-files '.env*'`, asks; so do `git log --oneline -- '.env*'` and `git diff --name-only -- '.env*'`. With an option that prints content, such as `git log -p`, and for a plain `git diff -- '.env*'` it is refused.

Changed: for a name protected in every folder, such as `.env.local` or a `.env` in a subfolder, a command that does not show the file is no longer refused:

- Text that only mentions it runs: the message of `git commit -m`, the title and body of `gh pr` and `gh issue`, the name of a test (`vitest -t`, `pytest -k`), and a here-document that `cat`, `tee`, `git commit` or `gh` stores. Where the text may go on to another program, the command asks.
- A command that creates or changes it asks: `cp`, `mv` or `ln` to it, `touch`, `chmod`, `>`, `>>`, `tee`, `vercel env pull`.
- A command that has a program load it asks too, since that program can read the file and may show its values: `source`, `node --env-file`, `bun --env-file`, `docker run --env-file`, `docker compose --env-file`, `docker build --secret`, `dotenv -e FILE --`, `dotenvx run -f`, `env-cmd -f`.

The question names the file, and full access runs such a command without one. A command that reads the file, or copies, moves or links from it, is refused, and so is a line that reaches it through a variable, a loop or `bash -c`: name the file directly. The `.env` of the project folder itself stays refused in all of these, but for the file of `docker build --secret`, which runs.

Upgrade: nothing to change for `@omega/core` users. A sandbox without an approval gate runs what is only asked about. To list other files whose names start the same way, name them, as in `find . -name '.env.example'`.
