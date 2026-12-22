---
"@omega/cli": patch
---

Fixed: leaving a chat in a folder you have not trusted now says how many scheduled tasks will not run. Schedules are saved only in a trusted folder; elsewhere they end with the chat, and it closed without a word about them. With `--json` the notice goes to stderr.
