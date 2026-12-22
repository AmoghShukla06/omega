---
"@omega/cli": patch
---

Fixed: `omega chat --continue "fix the failing test"` runs the prompt in the last-active session. The word after `--continue` was read as a session title, so the command exited 1 with `no saved session titled "fix the failing test" in this project`. A title is now given as `--continue=<title>` (for example `--continue="parser fix"`); a word after a bare `--continue` is the prompt, with one exception: when it is exactly the title of one saved session, chat reopens that session as before, runs no turn, and says which one it chose. If several sessions have that title, if more words follow it, or if the saved sessions cannot be read, chat says so and exits 1 without starting a turn. `omega chat --continue -- "<prompt>"` always sends a prompt. Shell completion offers session titles after `--continue=`, and `omega chat --help` shows both forms. Scripts that used `--continue "<part of a title>"` must switch to `--continue="<part of a title>"`.
