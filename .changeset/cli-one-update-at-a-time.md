---
"@omega/cli": patch
---

Fixed: two `omega update --yes` runs at the same time no longer destroy the copy that `omega update rollback` needs. Only one update or rollback of an `install.sh` copy now runs at a time; the other says so, changes nothing and exits 1. An update also looks at the version that is installed now, not the one its own window started from, so it never installs the same version twice. `omega update rollback` refuses when the kept copy is the version already installed, where it used to report a rollback from a version to itself.
