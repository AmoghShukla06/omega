---
"@omega/cli": patch
---

Fixed: with `OMEGA_OFFLINE=1`, Omega no longer contacts an update server. The daily check at chat launch used to run for a copy installed by `install.sh` and for a source checkout, and `omega update --yes` still downloaded a release. Now no check starts and no update notice is shown, and `omega update` says that offline mode is on, requests nothing and exits 1. `omega update rollback` is unchanged.
