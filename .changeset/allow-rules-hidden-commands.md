---
"@omega/core": patch
"@omega/cli": patch
---

Security: shell command segments now list a command's `NAME=value` prefix and what a substitution inside an assignment, a redirect or a here-document runs, so an allow rule or a remembered approval for `git fetch` no longer covers `GIT_SSH_COMMAND=… git fetch`. A command-scoped managed allow no longer covers a line that writes a file through a redirect, settings import keeps a profile token file only while its server is unchanged, and an invalid `.omega/hooks.json` entry whose event cannot be told refuses tool calls.
