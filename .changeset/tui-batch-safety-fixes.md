---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: `/import agents` reads a repository's `.agents/` files only in a trusted folder, never follows their symlinks, and leaves the repository's MCP servers to `omega migrate`; config warnings no longer print terminal control sequences from a repository's config or flag the `theme` key Omega writes itself; `OMEGA_LOCAL_ONLY=1` now also stops OTLP trace and log export and remote TrajectDB sends; `/mcp reconnect`, `/mcp add`, imports and live `/resources` and `/prompts` probes keep remote MCP servers disconnected under `OMEGA_OFFLINE=1`; background coder lanes honour `/privacy mask on`; `/task <id> --follow` streams in the full-screen chat, stops on Esc, and shows one line per sentence instead of one per token; `/background <task>` keeps its researcher default; configured goal gates run only from `setup.verificationCommands`, only during `/goal`, and not after a turn edits a file that defines them, including a script a gate names, and a goal whose gates cannot run stops as blocked; `/delegate` runs an agent's own model only once it is admitted.
