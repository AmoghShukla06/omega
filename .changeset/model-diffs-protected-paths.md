---
"@omega/cli": patch
---

Fixed: the diff `/review` sends to the model, the workspace diff the interactive chat gives its built-in reviewer, and the diff excerpt a finished background task adds to its merge prompt now leave out changes under the project's protected paths (`.env`, `.ssh`, `secrets`) and say so. `/diff`, which only you see, is unchanged.
