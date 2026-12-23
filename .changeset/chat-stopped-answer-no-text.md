---
"@omega/cli": patch
---

Fixed: stopping an answer in line-mode chat before any of its text was shown (Ctrl-C, `/stop` or `/cancel`) no longer leaves an empty message in the session. Anthropic refuses a conversation that holds one, so every later message in that session failed, also after `--continue`. A session that already holds an empty answer opens and works again. When you reopen a session whose last answer was stopped this way, the chat says that your last message has no saved answer.
