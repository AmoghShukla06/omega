---
"@omega/cli": minor
---

Added: more control when several chats or background tasks work on one repository.

- `omega chat --worktree <name>` takes `--from <ref>` for the starting point (a missing remote branch is fetched) and `--branch <name>` for the branch name. `worktree.root` in the chat config chooses where worktrees are created. A worktree is held by one chat at a time; `--shared` allows more. A chat that starts in a checkout another chat is using says so.
- `/background [agent] [--from <ref>] <task>` starts a background task from the ref you name, `/task <id> --follow` follows its output, and `/claims` shows which files and resources the running tasks hold.
- `.omega/worktree.json` names a setup command for new worktrees, such as an install step. It runs only in a trusted folder, with a limited environment and a 10-minute limit.
- Each background task gets its own `PORT`, port range, `COMPOSE_PROJECT_NAME` and database suffix (`OMEGA_LANE_DB_SUFFIX`), so parallel dev servers and databases can stay apart.
- Before the checkout of a finished background task is removed, its changes are saved as a patch, and the task shows the path. After one task is merged, the others are marked as behind.
