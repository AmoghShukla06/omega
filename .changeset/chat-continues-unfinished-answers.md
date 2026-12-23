---
"@omega/cli": minor
---

Changed: in the full-screen `omega chat`, when you ask for work and the answer says that steps are still open, the chat continues once by itself. It adds one pass at most, and questions and requests for a plan are left alone.

Upgrade: this is on by default and can use one more model turn for such a request. To turn it off, set `autoContinue` to `false` in the chat config, or start with `OMEGA_TUI_AUTO_CONTINUE=off`.
