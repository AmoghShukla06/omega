---
"@omega/cli": patch
---
Fixed: the card of a tool that was stopped by a rule now names the rule. A workspace hook, a permission profile, the managed settings and the sandbox network setting each have their own card, and the network card shows the whole fix. These cards used to say that the tool could not complete, and told you to check the connection. A tool that fails now gets that advice only for a network error, and a file permission error points at the permissions. The offer to add a read directory appears only for a refused read. A call refused by a hook now also tells the model that a hook in `.omega/hooks.json` refused it.
