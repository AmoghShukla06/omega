---
"@omega/cli": patch
---

Fixed: ten CLI test files that still expected the memory commands to throw on a bad flag now check what the strict flag parser does (exit code 2, with the reason on stderr or in the `--json` error), and they run again in `pnpm test` instead of being skipped by the test quarantine. The published CLI is unchanged.
