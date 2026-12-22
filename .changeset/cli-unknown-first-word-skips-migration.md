---
"@omega/cli": patch
---

Fixed: a first word that no command can spell, such as one starting with a digit, a capital letter or a path, is now refused as an unknown command before the automatic `~/.omega` upgrade runs, so the refusal no longer reads `connect.json` first. Flag-first runs such as `omega --continue` and every real command still run the upgrade as before. Two CLI test suites that count connect-store reads are back in the regular run, with their file mocks updated for the store's current reads, and the display-cut census is synced to the current source.
