---
"@omega/cli": patch
---

Fixed: at the line-mode question "Trust this folder?", text that is not one of its answers, such as `yes` or your first message, now gets the question again, up to 3 times. It used to count as "decide later" and was lost. A message you typed there is kept: press ↑ at the chat prompt to bring it back. Only `trust` trusts the folder, as before.
