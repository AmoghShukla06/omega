---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a very long command line no longer ends the turn with an error, and checking one takes less time. The chat asks you about a line it could not check to the end, also in full access: the card shows the whole line, says that deny rules and protected paths were not applied to it, and covers one run. Omega refuses such a line, and says to save it as a script file or to split it, when nobody can answer, when a managed policy is set, and when the permission profile has a deny rule for commands.

Upgrade: in `@omega/core`, `inspectCommand` can report the new factor `line_not_fully_checked` in `unresolved`, only for a sandbox that asks a person (`LocalSandbox` has a protected method for it, `mayStartUncheckedLine`). Every other sandbox refuses the line. If a command is refused as too long to check, save it as a script file and run that file.
<!-- api-compatible: @omega/core#SandboxCommandUnresolved.factor - a union that gains one value; every value it held before is still valid -->
<!-- api-compatible: @omega/core/framework#SandboxCommandUnresolved.factor - a union that gains one value; every value it held before is still valid -->
