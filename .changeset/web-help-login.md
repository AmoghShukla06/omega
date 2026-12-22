---
"@omega/cli": patch
---

Fixed: `omega web --help` and its reference page say how the login works. They said the GUI has no authentication, although the printed address holds a one-time token and every request without that login is refused, and they left out `--token-file` and `--max-output-tokens`. The 401 answer also points to `--token-file`, which a server with no terminal needs.
