---
"@omega/cli": patch
---

Fixed: a very long model name in a settings file no longer slows the start. A `model` of more than 2,048 characters in the user or project chat config is not used, and a warning says so.
