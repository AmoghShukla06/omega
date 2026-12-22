---
"@omega/cli": patch
---

Fixed: `OMEGA_AUTO_UPDATE=disabled` (or `never`, or any other value Omega does not know) now turns automatic updates off. Before, only `0`, `false`, `no` and `off` did, and any other value left them on without a word, so Omega still replaced its own install. The same holds for an `"autoUpdate"` in `~/.omega/config.json` that is not `true` or `false`. `omega update --check` names a value it does not know, and `omega update --auto` names the setting that turned updates off.
