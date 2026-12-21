---
"@omega/core": patch
"@omega/cli": patch
---

Security: shell command segments now list a command's `NAME=value` prefix and what a substitution inside an assignment, a redirect or a here-document runs, so an allow rule or a remembered approval for `git fetch` no longer covers `GIT_SSH_COMMAND=… git fetch`. Redirects are read with bash quoting, so `x>f`, `1<>f`, `>&f` and `{fd}>f` count as file writes and no longer ride a remembered approval or a managed allow. A managed allow for a command extends only by plain operands, so `git push` no longer pre-approves `git push --receive-pack=…`. `operation:`, `path:` and `risk:` allows never pre-approve a command the safety net flags, and `path:` rules match where a path resolves, including `./`, `..` and `//` spellings. Settings import keeps a profile token file only while its server is unchanged, and never copies local secrets into a server whose url, command, working directory, env or headers changed. An invalid `.omega/hooks.json` entry whose event cannot be told refuses tool calls.

Upgrade: a managed `tools.allow` command rule no longer covers options after the command it names (`npm test --watch` asks under `allow: ["npm test"]`). Add the full command, or a `*` pattern, to keep pre-approving it.
