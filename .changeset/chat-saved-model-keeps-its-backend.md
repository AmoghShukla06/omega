---
"@omega/cli": patch
---

Fixed: `omega chat --backend <name>` in a project that saves another backend now uses the model your own `~/.omega/config.json` saves for `<name>`. Before, the project's saved backend hid your saved model, and chat ran the first model the provider lists. A project config that names only a backend no longer gets the model you saved for a different one.
