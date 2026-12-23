---
"@omega/cli": patch
---

Fixed: `omega personal recover --apply` no longer installs or starts a login service that could only fail. The service it wrote ran `omega personal supervise`, which needs the hosted Future AGI product, so macOS started it again without end. The plan, the output and exit code 0 stay as they were, and one line on stderr names the step that was left out. A service that another installation wrote is still started by `--activate-service --apply`.
