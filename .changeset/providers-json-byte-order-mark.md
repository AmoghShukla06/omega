---
"@omega/cli": patch
---

Fixed: a `providers.json` that starts with a byte order mark is read. While your own `providers.json` cannot be read, a project's providers stay out of use, as they do for `models.json`.
