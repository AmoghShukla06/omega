---
"@omega/studio": patch
---

Fixed: Studio no longer drops a model price that another process saves right after Studio has written `prices.json`. Before, Studio did not notice the other change, so calls to that model were priced without it, and the next price you set removed it from the file.
