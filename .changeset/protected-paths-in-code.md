---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sandbox command is now checked for protected paths in more places of a command line, such as quoted code, addresses and git object names. It is refused when one of them names a protected path, as code for `node -e` that reads `.env` does; in a `LocalSandbox`, which `omega chat` and `omega web` use, so is text in quotes, such as a PR body that names `.env`. The refusal says that a name in the command looks like the protected path. A command that only lists names, such as `ls`, `find`, `test -f` or `git ls-files`, asks for approval when it names such a path below the root, and is refused when its output goes to a program that could open the files. What was free as text stays free: what `echo` and `printf` print on the screen or into a file (it asks when the line names that file once more), and what `grep`, `rg`, `git grep` and Omega's own `grep` tool search for. Templates such as `.env.example` are not protected. This applies to `antiLeak.forbiddenPaths` and `antiLeak.forbiddenNames`.

Upgrade: nothing to change in code that uses `@omega/core`. If a script you run through the agent opens a protected file, run it in your own terminal, or put the settings the agent needs in `.env.example`. To write a file that quotes such a name, use the file tool; for a pull request, write the text to a file and pass `--body-file`.
