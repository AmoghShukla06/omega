---
"@omega/core": patch
---

Fixed: command allowlists can explicitly trust exact canonical command lines, so approved nested shell commands are usable on unattended surfaces without weakening the existing denylist or visible-program checks. Refusals now name `trustedCommandLines` as the setting for deliberately nested commands.
