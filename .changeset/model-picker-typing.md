---
"@omega/cli": patch
---

Fixed: text typed or pasted while the full-screen `/model` picker is open now filters the list instead of running its shortcut keys. Before, a digit could choose a provider and then a model, and the letter `a` turned on automatic model choice for every later turn, with the rest of the text left in the message box. The filter matches a provider's name and the models your connected providers list, and Enter on text that matches nothing does nothing. `1` to `9` now only move the highlight, in the provider list and in a provider's model list, and Enter chooses; a digit with more text after it is part of the filter. In a model list, press ↓ to reach the custom id row when no model matches. Automatic model choice is now the last row of the picker.
