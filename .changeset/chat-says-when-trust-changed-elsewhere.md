---
"@omega/cli": patch
---

Fixed: `omega chat` now tells you when the folder's trust changed outside the chat, for example in another window or with `omega permissions trust-directory`. A running chat already followed the new decision from its next message, while its launch line still said that it ran reduced. Before that message goes out, it now says whether the session still runs reduced and which instruction files came in or went out. Line mode prints the line on stderr, with the skills it loaded.
