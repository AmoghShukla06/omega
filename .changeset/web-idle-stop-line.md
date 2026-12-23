---
"@omega/cli": patch
---

Fixed: `omega web` prints `omega web — stopped.` on every clean stop. With no request running it used to exit without a word, so a log did not show whether it was stopped or had crashed.
