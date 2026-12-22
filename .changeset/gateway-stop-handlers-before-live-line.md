---
"@omega/cli": patch
---

Fixed: `omega gateway` listens for SIGINT and SIGTERM before it prints its `✓ live on` line, so a supervisor that stops the bot as soon as that line shows gets `omega gateway — stopped.` and exit 0, not a process killed by the signal. The stop removes both listeners.
