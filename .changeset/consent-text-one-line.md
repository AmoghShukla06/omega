---
"@omega/core": patch
"@omega/cli": patch
"@omega/agent-harness": patch
---

Security: text that comes from outside Omega is now shown as plain text wherever Omega asks for consent or trust, or lists what is installed. Control and escape characters, line breaks, text-direction controls and invisible characters are written out as `\uXXXX`, so such text cannot move the cursor, clear or reorder a line, or add a line of its own. This covers `omega plugins add`, `list`, `inspect` and `verify`, `omega hub add`, `run`, `show` and `list`, `omega mcp add`, `list` and `test`, MCP forms, `omega permissions`, the directory-trust questions and `/cd`, `omega skill` and `/skills`, `omega capability-packs`, and the `omega-agents` approval question. `--json` output is unchanged.

Security: `omega plugins add` now prints the command each server runs last, right above the question, whole and with its arguments quoted. A long description, a long list of declared parts or a long name is cut with a count. When the commands do not fit the screen, a notice above the question says how many lines there are to scroll back to and how each one starts.

Security: a plugin manifest is refused when its `name`, `publisher`, a tool name or a contribution name holds a control character, a line break or a text-direction control. Ids, server names and configuration names already had a strict pattern.

Upgrade: `parseOmegaPluginManifest` in `@omega/core` returns `ok: false` for such a manifest. A plugin installed earlier with one is still listed and can be removed, but is not started; correct the name in its `omega.plugin.json` and run `omega plugins add <dir>` again.
