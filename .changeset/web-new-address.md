---
"@omega/cli": patch
---

Added: press Enter in the terminal that runs `omega web` for a new login address. The printed one works once, and after that the only way in from another browser, or after closing the page, was to restart the server and lose its chats. Without a terminal, `SIGUSR2` writes a new token to the `--token-file`. Each address still works once and for 10 minutes, a new one replaces the last, and browsers that are already logged in stay so.
