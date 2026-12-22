---
"@omega/cli": patch
---

Fixed: `/getstarted` in line-mode chat lists and counts the providers you added with `omega providers add` or in `providers.json`, and `/getstarted use <id>` accepts them. Before, it showed only the built-in providers and answered "unknown provider" for yours.
