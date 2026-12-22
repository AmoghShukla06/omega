---
"@omega/cli": patch
---

Fixed: pasting into `omega chat --no-tui`.

- A pasted block is now one prompt that keeps its line breaks and waits for Enter. Before, every pasted line became its own model turn. In a terminal that does not mark pastes, lines that arrive together are one prompt too, and slash commands among them still run on their own.
- Ctrl-C during a turn now stops that turn and keeps the chat open, as the status line says. Before, it let the turn finish and then ended the chat. `/stop` and Ctrl-C also drop pasted input that is still waiting. Typed follow-ups stay.
- Approval, folder trust and other questions now refuse a pasted block. It is kept for the next message; at the folder trust question it is ignored. One pasted value, such as a link, can still answer a question after Enter.
- The terminal's paste mode is switched off again when the chat ends, including on a crash or a signal.
