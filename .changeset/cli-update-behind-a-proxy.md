---
"@omega/cli": patch
---

Fixed: `omega update` works behind an HTTP proxy. The install step refused a good release whenever Node printed a warning of its own, which some Node versions do when a proxy is set. It now decides by the result of its checks. A release that is damaged, incomplete or of another version is still refused, and the installed copy keeps working.

Fixed: on a copy installed by `install.sh`, `omega update --auto --background` started by hand behind a proxy no longer waits for its own launcher.

Upgrade: the installed copy does the check, so a copy that is refusing releases behind a proxy needs `NODE_NO_WARNINGS=1 omega update --yes` once, or a fresh install. Later updates need nothing extra.
