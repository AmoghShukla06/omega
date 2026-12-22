---
"@omega/cli": patch
---

Fixed: `/getstarted use <provider> <model>` in line-mode chat saves the model you name; it used to save the provider's default and say nothing. Any further words are refused and nothing is saved.
