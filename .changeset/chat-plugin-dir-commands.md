---
"@omega/cli": patch
---
Fixed: `omega chat --plugin-dir <dir>` now also loads the prompt commands that the plugin's `omega.plugin.json` lists, as `/plugin:<id>:<name>`, for that session only. The folder's copy replaces an installed copy of the same plugin, its MCP servers included, and a folder that cannot be loaded, or has the same id as an earlier one, is named with the reason. The `commands/*.md` files of a Claude Code plugin load once it is installed with `omega plugins add`.
