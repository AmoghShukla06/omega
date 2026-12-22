---
"@omega/cli": patch
---

Fixed: 11 CLI tests in nine files that the test quarantine skipped run again in `pnpm test`. The memory command tests still expected a throw on a bad flag; they now check what the strict flag parser does (exit code 2, with the reason on stderr or in the `--json` error). The rest followed help text, a trace line and a docs link that have since changed, or already passed. The published CLI is unchanged.
