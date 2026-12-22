---
"@omega/cli": patch
---

Fixed: `@words`, image links and image paths inside a big paste (the ones shown as `[pasted N lines — sent in full]`) are no longer attached to the message; only what you type around the paste is read for attachments, and the pasted text reaches the model unchanged. A file attached with `@path` is now cut at 64 KB as well as at 400 lines, and the notice says so, so one minified file cannot fill the context window.
