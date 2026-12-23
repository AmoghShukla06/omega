---
"@omega/cli": patch
---

Fixed: After another program stopped the chat, for example with `kill -STOP`, and `fg` brought it back, keys did nothing until Enter was pressed, and a pasted text could be sent line by line. The chat takes keys and pastes as before the stop now.
