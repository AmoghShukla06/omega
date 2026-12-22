---
"@omega/cli": patch
---

Fixed: nine CLI test files skipped by the test quarantine run again in `pnpm test`. Five memory command tests still expected a throw on a bad flag; they now check what the strict flag parser does (exit code 2, with the reason on stderr or in the `--json` error). Three tests followed help text, a trace line and a docs link that have since changed, and one quarantine entry was stale. The published CLI is unchanged.
