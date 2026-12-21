---
"@omega/cli": patch
---

Fixed: `omega chat --continue "fix the failing test"` runs the prompt in the last-active session. The word after `--continue` was read as a session title, so the command exited 1 with `no saved session titled "fix the failing test" in this project`. A title is now given as `--continue=<title>` (for example `--continue="parser fix"`); a word after a bare `--continue` is always the prompt. Shell completion offers session titles after `--continue=`, and `omega chat --help` shows both forms. Scripts that used `--continue "<title>"` to pick a session by title must switch to `--continue="<title>"`.
