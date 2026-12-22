---
"@omega/cli": patch
---

Fixed: "quick setup" on the start card keeps the provider and model you already chose (`--model`, or the saved project or user model) when a connected provider has it, instead of saving the provider's default model over it. The card now names both the provider and the model, and exactly that pair is used and recorded in the config history. When the session could not start, quick setup now starts it on that choice, and says "setup complete" only if it runs. The model picker and `/model <name>` also know every model a provider in `providers.json` names, not only its default.
