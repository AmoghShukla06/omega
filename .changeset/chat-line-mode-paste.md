---
"@omega/cli": patch
---

Fixed: pasting into `omega chat --no-tui`.

- A pasted block is now one prompt that keeps its line breaks and waits for Enter. Before, every pasted line became its own model turn. In a terminal that does not mark pastes, lines that arrive together are one prompt too, and slash commands among them still run on their own.
- Ctrl-C during a turn now stops that turn and keeps the chat open, as the status line says. Before, it let the turn finish and then ended the chat. `/stop` and Ctrl-C also drop pasted input that is still waiting. Typed follow-ups stay.
- Approval, folder trust and other questions in the chat now refuse a pasted block. It is kept for the next message; at the folder trust question it is ignored. An answer is taken once the terminal has been quiet for a tenth of a second. If the end of a paste never arrives, the chat shows a code to type before it accepts an answer. In a terminal that does not mark pastes, a block that pauses for longer than that tenth of a second cannot be told from typing. One pasted value, such as a link, can still answer a question after Enter. In a terminal that does not mark pastes, a single pasted line that ends in a line break is taken as a typed answer, so pasting `o` and a line break at an approval approves it.
- The terminal's paste mode is switched off again when the chat ends, including on a crash or a signal.
