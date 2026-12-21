---
"@omega/cli": patch
---

Fixed: workspace agents now run background and delegated lanes on their configured model when this chat has it registered (otherwise on the chat model, as before), with the selected model shown in the background start receipt and `/agents`. Managed settings and the org model policy can block an agent's own model.
