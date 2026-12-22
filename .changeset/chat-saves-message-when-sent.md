---
"@omega/cli": patch
---

Fixed: `omega chat` saves your message when you send it, not when the turn ends. A chat that is killed, hung up or closed mid-turn keeps the question, and the full-screen chat also keeps the reply so far. The resumed chat says when the last message has no saved answer. The exit line says `session saved` only after a save that worked: otherwise it says that nothing was saved, or that only earlier messages were, with the reason. The full-screen chat also reports a save that fails during the session.
