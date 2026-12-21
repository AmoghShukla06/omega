---
"@omega/cli": patch
---

Fixed: scheduled chat tasks can target a validated saved workflow, reload edited workflow files before each run, and start the workflow as a background lane instead of treating its command as prompt text. Each fire checks again that the target is still a loaded saved workflow, so a schedules file cannot run any other slash command, and the background schedule runner leaves a workflow schedule due until a chat is open.
