---
"@omega/cli": minor
---

Changed: `omega chat` with piped input exits with status 1 when any of its turns failed. Before, only `--json` sessions did. Later turns still run.

Upgrade: a script that pipes prompts into `omega chat` and stops on a non-zero status now stops when a turn fails. To go on regardless, ignore the status, for example with `|| true`.
