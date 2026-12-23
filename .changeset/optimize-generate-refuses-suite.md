---
"@omega/cli": patch
---

Fixed: `omega optimize --generate` refuses `--suite` with exit code 2 and runs nothing. It read the value as the plan file, or ignored it when `--plan` was given. List the eval suites under `evalSuites` in the plan file.
