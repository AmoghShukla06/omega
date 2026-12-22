---
"@omega/cli": patch
---

Fixed: when a project's `.omega/chat.config.json` chooses the offline `echo` backend, the chat now says so at the start, and the header, the status line and the resume command say `echo`. A `--model` you pass yourself is still shown as given.
