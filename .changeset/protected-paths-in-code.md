---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a sandbox command is now refused when a quoted string in code it runs, such as `node -e` or `python3 -c`, names a protected path, whatever other arguments stand beside it, and when a protected path follows an `@` or a `:`, as in curl's `@FILE`, git's `HEAD:FILE` and a container's `FILE:/path`. Email addresses, package names such as `@scope/env`, web addresses and `user@host:FILE` are not read as such paths. The refusal says that a name in the command looks like the protected path. A bare `.git` in a list of folders to skip, such as `['.git','node_modules']`, is still allowed; a path inside `.git` is not. This applies to `antiLeak.forbiddenPaths` and `antiLeak.forbiddenNames` in a `LocalSandbox`, and to the shell of `omega chat` and `omega web`.

Upgrade: nothing to change for `@omega/core` users. If a script you run through the agent opens a protected file, run it in your own terminal.
