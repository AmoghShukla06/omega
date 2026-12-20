---
"@omega/cli": patch
---

Fixed: `omega run --review` (and `--permission-store`) no longer lets a standing grant in the permission store (`workflow`, `session` or `until-revoked`) approve a gated MCP call while the run's directory is not trusted. The store is an unsigned file in the workspace by default, so in a reduced or undecided directory the call is queued as a new request, and the request line names the withheld grant and the command that trusts the directory. One-shot grants, and the answer to the run's own request during `--approval-wait`, still apply. In the chat TUI, the API key card wraps its storage note and key hints instead of cutting them, so "esc or ctrl-c cancel" stays visible at 60 columns.
