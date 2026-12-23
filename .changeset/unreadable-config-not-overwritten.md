---
"@omega/cli": patch
---

Fixed: `omega mcp` commands and `omega theme` no longer replace a config file they cannot read. When `~/.omega/config.json` (or, with `--scope project`, `.omega/chat.config.json`) held a comment, a trailing comma or another mistake, `omega mcp add`, `omega mcp add-json` and `omega theme <name>` treated it as empty and saved only their own setting, and everything else in the file was gone. They now leave the file as it is, say that it is not valid JSON, and exit 1, as the other settings commands already do. A blank file still counts as empty.
