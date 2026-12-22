---
"@omega/cli": patch
---

Fixed: `omega plugins add` says when the plugin takes the place of an installed one with the same id. It names the installed version and its folder before it asks and after it installs, and with `--json` in a new `replaces` field. Before, it replaced that plugin without a word. Adding a plugin again with `--yes` works as before.
