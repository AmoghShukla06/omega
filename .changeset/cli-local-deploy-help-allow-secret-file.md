---
"@omega/cli": patch
---

Fixed: `omega deploy --local-docker --help` now lists `--allow-secret-file <path>`. A local deploy bundles the project and honours the flag, but its help page left it out.
