---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: `/import agents` reads a repository's `.agents/` files only in a trusted folder, never follows their symlinks, and leaves the repository's MCP servers to `omega migrate`; config warnings no longer print terminal control sequences from a repository's config or flag the `theme` key Omega writes itself; `OMEGA_LOCAL_ONLY=1` now also stops OTLP trace and log export and remote TrajectDB sends; `/mcp reconnect` keeps remote servers offline under `OMEGA_OFFLINE=1`; background coder lanes honour `/privacy mask on`; `/task <id> --follow` streams in the full-screen chat, stops on Esc, and shows one line per sentence instead of one per token; `/background <task>` keeps its researcher default; configured goal gates run only from `setup.verificationCommands`, only during `/goal`, and not after a turn edits the file that defines them.
