---
"@omega/cli": patch
---

Fix stored credential lifecycle and profile isolation: scrub deleted secrets from backup files, reclaim stale lockfiles with owner PID metadata, refuse invalid OMEGA_PROFILE values, honor persisted active profiles in credential and gateway auth stores, and prevent orphaned or cross-project key deletion on custom provider add/replace/remove.
