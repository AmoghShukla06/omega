---
"@omega/cli": patch
---

Security: a `backend` or `model` in a chat config file that holds a control character is now ignored when the file is read, with a warning that names the key and not its value. This covers terminal escape sequences, line breaks and bidirectional marks. Before, `omega chat` printed the text as it was in the header, the status line and the resume command, also for a project file in a directory that is not trusted.
