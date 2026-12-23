---
"@omega/cli": patch
---

Fixed: On a slow terminal, pressing Space twice in the full view of a long change could skip a page before it was drawn. The card then asked for the whole review again. A key now scrolls on only from a page that is on screen, so no page is skipped.
