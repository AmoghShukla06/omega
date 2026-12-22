---
"@omega/cli": patch
---

Fixed: `omega chat --continue "fix the failing test"` runs the prompt in the last-active session. The word after `--continue` was always read as a session title, so the command exited 1 with `no saved session titled "fix the failing test" in this project`. A word that matches the title of a saved session, whole or in part and ignoring letter case, still reopens that session as before; chat runs no turn and says which session it chose. If several sessions match, chat lists them and exits 1. It also exits 1 when no title matches but a saved session could not be read. `--continue "<title>" "<prompt>"` works as before: the prompt goes to the session with that title, and chat exits 1 without a turn when no title matches. `omega chat --continue -- "<prompt>"` always sends a prompt, and `--continue=<title>` always means a title. Shell completion offers session titles after `--continue=`, and `omega chat --help` shows both forms.
