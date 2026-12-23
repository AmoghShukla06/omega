---
"@omega/agent-server": minor
---

Added: ACP prompts keep their image blocks as model input. `promptBlocksToContent` turns a prompt's blocks into text, or into text and image content parts when it has images, and a session history entry carries that `content`.
