---
"@omega/core": patch
---

Security: a `*` in a command-approval rule, a command denylist rule or a protected patch path now matches any character, line breaks included. A sandbox with `dockerSocket: "host"` asks about every command no `deny` rule refuses, whatever the command's text and whatever its `allow` rules or `defaultDecision` say.
