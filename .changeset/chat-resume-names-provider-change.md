---
"@omega/cli": patch
---

Fixed: a chat that reopens a session (`--continue`, `--session`, `/resume`) on another provider or model than its last message went to now says so before the first message is sent, with the `/model` command to go back. This includes providers you added yourself, and moving between line mode and the full-screen chat. The saved history used to go to the other provider without a word. The `--json` resume record has `previousRoute`. When the launch named `--backend` or `--model`, the exit line repeats them in its resume command, as the one-shot line already did, and `/model` names the provider when it changes.
