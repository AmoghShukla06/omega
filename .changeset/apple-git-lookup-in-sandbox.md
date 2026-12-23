---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on a Mac with Xcode, `git` and `python3` could take about a second longer on every run in the sandbox, because Apple's launchers looked the program up again each time. Omega now has macOS remember the answer once, in the background, when the sandbox starts.
