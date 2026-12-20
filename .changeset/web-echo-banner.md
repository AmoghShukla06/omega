---
"@omega/cli": patch
---

Fixed: `omega web` now says plainly when it runs on the offline echo model. Before, the page only showed `model: echo` in small grey text, so typed questions came back word for word with no explanation. On echo the page shows a banner, and the start line in the terminal says the same: no AI model is connected, so replies repeat your message, and here is how to connect one (`omega login anthropic --api-key`, then `omega web --backend anthropic`, or `omega web --backend claude-code --model sonnet` for a Claude subscription, chat only). With a real model the banner does not appear.
