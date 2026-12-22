---
"@omega/cli": patch
---

Fixed: a message or command sent in the full-screen chat while the session is still starting, or while `/resume` switches the session, is no longer lost. It runs once, in the order sent, after the prompts saved with the session. If the session cannot start, the messages go back into the message box, and text you had not sent yet stays there too.

A permission mode chosen while the session is starting (`/mode`, Shift+Tab) is now in force before the first message runs, and so is `--mode=plan` on the command line. If the mode cannot be used, the chat says so and puts the messages back into the message box. Commands that restrict, stop or cancel run before waiting messages, `/queue clear` also drops the messages that wait for the start, and `/stop` takes them back into the message box.
