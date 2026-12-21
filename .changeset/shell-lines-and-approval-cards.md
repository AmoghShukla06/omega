---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: shell command lines are now read the way bash and the programs in them read their words before Omega decides whether a line needs approval. A redirect glued to a word or a closing quote (`echo "1">notes.txt`) counts as a write; `--` after a wrapper such as `env` or `timeout` no longer hides the program it runs; a program behind a launcher such as `flock` or `strace` is checked like the program itself; options that move a program to another directory first (`env -C`, `tar -C`, `make -C`) are followed before protected paths are checked; abbreviated git options (`git clone --conf=…`, `git config --fil …`) are recognised; git commands that reach a protected repository through a symlink are refused; and recursive removal is rated by `rm`'s own options in every spelling.

Fixed: approval cards and remembered approvals now show and bind what actually runs. A forged tool's test-run card shows the code and its sha256; an orchestration script approved in the Console is bound to the whole card, including its args and limits; an allow rule covers whole words only and never a redirect it did not show; an MCP server's tool name appears in approval text as one bounded line; and saved "always allow" rules are tied to the workspace they were saved in. Rules saved by an earlier version are set aside the next time a rule is saved, so a command approved with "always" asks once more.
