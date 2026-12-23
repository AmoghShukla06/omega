---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: crash reports no longer hold the message of an error, in the terminal app, `omega serve`, Studio and the TypeScript SDK. They name the error's class and code when these are known ones, list only the stack frames in Omega's own packages, and count the others. Crash reports waiting in the offline queue are cleaned the same way.
