---
"@omega/cli": patch
---

Added: when a turn in `omega chat` changes test, snapshot or fixture files that already existed, a line under the answer names them: "Existing test files changed in this turn: …". It comes from the turn's own edits, not from the model, and shows whatever the check's verdict is.
