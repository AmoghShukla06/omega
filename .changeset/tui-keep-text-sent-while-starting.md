---
"@omega/cli": patch
---

Fixed: a message or command sent in the full-screen chat while the session is still starting, or while `/resume` switches the session, is no longer lost. It runs once, in the order sent, after the prompts saved with the session. If the session cannot start, the messages go back into the message box, and text you had not sent yet stays there too.
