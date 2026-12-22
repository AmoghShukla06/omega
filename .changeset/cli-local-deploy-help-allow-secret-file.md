---
"@omega/cli": patch
---

Fixed: `omega deploy --local-docker --help` now lists `--allow-secret-file <path>`. A local deploy bundles the project and honours the flag, but its help page left it out. The flag is still documented for `omega deploy` and `omega deploy bundle` only; the local env set, env unset, scale, rollback and teardown pages do not list it, because those commands do not bundle anything.
