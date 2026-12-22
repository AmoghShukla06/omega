---
"@omega/cli": minor
---

Added: in the full-screen chat, a command the agent starts in the background keeps running after its turn, so a dev server or a long test run stays up while you keep talking. Later turns can read its new output or stop it. `/ps` lists it with its newest output line and `k` stops it, and the tray says how it ended. The approval card says that the command runs in the background and for how long at most. Closing the chat stops every background command and what it started. On macOS and Linux this also holds when the chat process is killed.
