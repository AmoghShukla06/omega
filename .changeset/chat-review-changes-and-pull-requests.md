---
"@omega/cli": minor
---

Added: reviewing what a chat changed, and turning it into a pull request, without leaving `omega chat`.

- `/diff` lists every changed file, and in line mode `/diff <path>` shows one file. In the full-screen chat the transcript view (Ctrl-T) shows changes side by side on terminals of 100 columns or more: `s` switches the layout, `[` and `]` jump between changes.
- `/pr` pushes the current branch and opens a draft pull request with the GitHub CLI (`gh`). It shows the commands and asks first, refuses the default branch, and gives you the existing pull request when there is one.
- `/run-summary` lists the edits, commits and background tasks of the session. `--export <path>` writes it to a file and `--json` prints it as JSON.
- When a request names files to produce, the chat checks at the end that each one exists and is not empty, and says which are missing.
