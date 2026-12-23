---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: plugins approved with an earlier version keep starting after an update. A manifest without prompt commands has the same fingerprint as in 1.9.0 again, so an update no longer reports unchanged files as `drifted`. A changed file or manifest is still reported, and the plugin is not started.

Added: `omegaPluginIntegrity` takes `emptyCommands: true`, to check a record made by a build that hashed an empty `commands` list. New records do not need it.

Upgrade: a plugin that already declared prompt commands when 1.9.0 or earlier approved it keeps its MCP servers. Its commands are listed as declared and not loaded until you run `omega plugins add <dir>` again.
