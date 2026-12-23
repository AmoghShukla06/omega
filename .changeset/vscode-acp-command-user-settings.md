---
"@omega/cli": patch
---

Changed: the VS Code and Cursor extension now reads `omega.acp.command` and `omega.acp.args`, which name the program it starts, from your user or remote settings only. A value in a project's `.vscode/settings.json` or in a workspace file is ignored.

Upgrade: if a project sets `omega.acp.command` or `omega.acp.args`, move both to your user settings ("Preferences: Open User Settings (JSON)"), or to the remote settings when you work over SSH, in a container or in WSL. Until you do, the extension starts its bundled ACP server.
