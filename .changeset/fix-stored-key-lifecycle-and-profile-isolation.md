---
"@omega/cli": patch
---

Fixed: stored credential lifecycle and lock recovery — scrub deleted secrets from backup files, use `@omega/core` `withFileLock` for race-free stale-lock recovery on `connect.json` and `providers.json`, refuse invalid `OMEGA_PROFILE` values with exit code 2, skip auto-migration on logout, and prevent orphaned or cross-project key deletion on custom provider add/replace/remove.
