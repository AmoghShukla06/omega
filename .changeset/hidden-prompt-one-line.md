---
"@omega/cli": patch
---

Fixed: text of several lines pasted at a hidden prompt (`omega login <provider> --api-key`, `omega setup`, a plugin's secret setting) is no longer shown on the screen, and its first line is no longer saved as the value. Omega says so and asks again.
