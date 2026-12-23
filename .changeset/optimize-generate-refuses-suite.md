---
"@omega/cli": patch
---

Changed: `omega optimize --generate` accepts a legacy `--suite` argument, warns once on stderr that it is ignored, and continues with the plan's `evalSuites`. Pass the plan with `--plan` and list its eval suites there. The warning is not included in `--json` output.
