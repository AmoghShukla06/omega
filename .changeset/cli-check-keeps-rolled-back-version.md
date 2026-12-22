---
"@omega/cli": patch
---

Fixed: after `omega update rollback`, running `omega update --check` no longer makes Omega forget the version you left. Before, the next background update installed that version again.
