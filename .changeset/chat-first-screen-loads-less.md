---
"@omega/cli": patch
---

Fixed: `omega chat` shows its first screen before it loads the program behind it. In 10 starts each on one Linux machine, the first screen appears after 0.30 seconds instead of 1.32 (median), and the first typed letter after 0.60 instead of 1.55. The longest wait for a typed letter to show is 0.33 seconds instead of 0.37. The program loads in parts, and typed keys are shown between them. The list of commands reads the folder's trust record less often, which counts when the home folder is on a slow disk. A key pressed on the first screen does not answer the folder trust question that opens after it: for its first 0.6 seconds that question takes no Enter, Esc, Space or arrow key. The update notice is printed above the chat and stays there.
