---
"@omega/cli": patch
---

Fixed: when an independent check refutes or cannot confirm a chat answer, the caveat shown under it is now saved with it. A resumed chat, `/history` and `/share` show it, and later requests and `/compact` tell the model that the answer was not confirmed. Before, only the live screen had it, so a resumed chat showed the claim with no warning.
