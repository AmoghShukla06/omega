---
"@omega/core": patch
"@omega/cli": patch
"@omega/agent-harness": patch
---

Security: text that comes from outside Omega is now shown as plain text wherever Omega asks for consent or trust, or lists what is installed. Control and escape characters, line breaks, text-direction controls and invisible characters are written out as `\uXXXX`, so such text cannot move the cursor, clear or reorder a line, or start a new line. The list of what a folder loads shows a space for most of them instead. The reason of a permission request is printed without them. This covers `omega plugins add`, `list`, `inspect` and `verify`, `omega hub add`, `run`, `show`, `list`, `search` and `outdated`, `omega mcp add`, `list` and `test`, MCP forms, `omega permissions`, the directory-trust questions and `/cd`, `omega skill` and `/skills`, `omega capability-packs`, and the `omega-agents` approval question. `--json` output is unchanged, except that `omega plugins list --json` and `inspect --json` give the written-out text of a plugin that was installed earlier with a name that is now refused.

Security: long lines with such text are now wrapped by Omega on a terminal, and every continued row starts with `↳`, so that a row in the middle of such text cannot be read as a line of its own. This covers the output of `omega plugins`, `omega hub run`, `show`, `list`, `search` and `outdated`, the withdrawn-version warning of `omega hub add`, `omega mcp list` and `test`, `omega permissions` lists and events, `omega skill list` and `verify`, `omega capability-packs`, the directory-trust questions, `/cd`, and `/help all` in line mode. A run of spaces in a command, a path or a name is written as its length, such as `[12 spaces]`. Output to a file or a pipe is not wrapped.

Security: `omega plugins add` now prints the command each server runs last, right above the question, whole and with its arguments quoted. A long description, a long list of declared parts or a long name is cut with a count. The question says to scroll up, and the start of the first three commands is repeated above it, whenever the list and the question do not fit the window together: every row they take is counted, wrapped lines, wide characters and the plugin's prompt commands included, and a terminal that does not give its size counts as too small. If the window changes size while the question is open, what was typed is discarded, and the list is printed and asked again for the new size.

Security: a plugin manifest is refused when its `name`, `publisher`, a tool name or a contribution name holds a control character, a line break or a text-direction control. Ids, server names and configuration names already had a strict pattern.

Upgrade: `parseOmegaPluginManifest` in `@omega/core` returns `ok: false` for such a manifest. A plugin installed earlier with one is still listed and can be removed, but is not started; correct the name in its `omega.plugin.json` and run `omega plugins add <dir>` again.
