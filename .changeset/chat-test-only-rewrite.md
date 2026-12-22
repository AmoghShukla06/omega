---
"@omega/cli": patch
---

Fixed: the check `omega chat` runs after a turn no longer says PASS when the turn only rewrote existing tests, snapshots or fixtures, or changed them after you asked it not to. It is a warning that names the files, in fast and deep mode, and a line under the answer says so. Adding new tests, or changing tests because you asked for that, still passes. "Don't forget to update the tests" is such a request, not a ban. "Fix the failing tests" asks for working code, so a turn that only rewrites them is still a warning.
