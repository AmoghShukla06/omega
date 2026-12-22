---
"@omega/cli": patch
---

Fixed: `omega chat --continue "fix the failing test"` runs the prompt in the last-active session. The word after `--continue` was always read as a session title, so the command exited 1 with `no saved session titled "fix the failing test" in this project`. A word that matches the title of a saved session, whole or in part and ignoring letter case, still reopens that session as before; chat runs no turn and says which session it chose. If several sessions match, chat lists them and exits 1. It also exits 1 without starting a turn when more words follow a matching word, and when no title matches but a saved session could not be read. `omega chat --continue -- "<prompt>"` always sends a prompt, and `--continue=<title>` always means a title. Scripts that used `--continue "<title>" "<prompt>"` must switch to `--continue="<title>" "<prompt>"`. Shell completion offers session titles after `--continue=`, and `omega chat --help` shows both forms.
