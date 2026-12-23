---
"@omega/cli": patch
---

Changed: the VS Code and Cursor extension now reads `omega.acp.mode`, the permission mode for new sessions, from your user or remote settings. From a project's `.vscode/settings.json` or a workspace file it takes only `read-only`, so a project can make sessions stricter but not looser.

Upgrade: up to 1.9.0 any value a project set for `omega.acp.mode` won over yours. `default`, `auto-edit` and `plan` in a project are now ignored. To keep one of them, set it in your user settings ("Preferences: Open User Settings (JSON)"), or in the remote settings when you work over SSH, in a container or in WSL.
