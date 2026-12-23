---
"@omega/cli": patch
---

Fixed: in the full-screen `omega chat`, the model calls of a turn you stop are in `/cost` and the status line as soon as you stop it. They were added only when the stopped work ended, which a tool that ignores the stop could hold up.
