---
"@omega/cli": patch
---

Fixed: `/merge-task` now shows the merge turn every file a background task made. New files appeared only as a folder name with no content, and the checkout the prompt pointed at could not be read, so new and binary files were easily left out. A task's summary now lists each new file and includes new text files in its diff, except those under protected paths (`.env`, `.ssh`, `secrets`), which it only names, and file tools can read the task's checkout, and only read it, until the merge turn ends. The same applies when the agent calls `request_background_merge`.
