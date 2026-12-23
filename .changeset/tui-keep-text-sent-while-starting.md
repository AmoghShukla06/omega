---
"@omega/cli": patch
---

Fixed: a message or command sent in the full-screen chat while the session is still starting, or while `/resume` switches the session, is no longer lost. It runs once, in the order sent, after the prompts saved with the session. If the session cannot start, the messages go back into the message box, and text you had not sent yet stays there too.

A permission command sent while the session is starting (`/mode`, Shift+Tab, `/permission-profile`, `/approve`, `/browser`, `/add-dir`) now covers the right messages: a stricter one is in force before the first message runs, and a looser one covers only what was sent after it. If a choice cannot be used, the chat says so and puts the messages back into the message box. Commands that restrict, stop or cancel run before waiting messages, `/queue clear`, `remove`, `edit` and `move` act at once, and `/stop` takes waiting messages back into the message box.
