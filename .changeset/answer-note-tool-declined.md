---
"@omega/cli": patch
---
Fixed: after you decline a tool you asked for, the line below the answer now says `Tool not run · you declined it`. It used to say `Tool ran but failed`. A tool that a rule, a hook or the sandbox stopped before it started is also reported as not run.
