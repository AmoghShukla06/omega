---
"@omega/cli": patch
---

Fixed: `omega chat` no longer counts a check as passed when the same turn changed a package.json check script (such as `test`) to always succeed, or when the test run exits 0 while its own summary counts a failed test. The answer gets a "Couldn't verify this answer" line, in a one-shot run too, and `/verify` shows a warning. Any other change to a check script is named below the answer.
