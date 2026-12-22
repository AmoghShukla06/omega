---
"@omega/cli": patch
---

Fixed: a line-mode or one-shot `omega chat` turn whose model makes the same tool call again and again with the same result no longer runs until it is killed. The model is told to change its approach every third time, and after 15 such calls with nothing new in between its tools are taken away and it is asked for the answer. `OMEGA_TOOL_REPETITION_GUARD=advisory` keeps only the notices, and `off` turns both off, as in the full-screen chat.
