---
"@omega/cli": patch
---

Fixed: `omega web` shows an answer while the model writes it. The whole answer used to arrive in one piece at the end, so the page looked stuck. A draft that the agent withdraws, because it goes on to use a tool or because a check refuses the answer, is taken off the page again. `POST /api/chat/stream` sends a `{ "replace": "..." }` frame with the text that is left when that happens; the `done` frame still holds the accepted answer.
