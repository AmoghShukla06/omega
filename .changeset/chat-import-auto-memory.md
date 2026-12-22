---
"@omega/cli": minor
---

Added: `/import claude memory` and `/import codex memory` import the local auto-memory of Claude Code and Codex as learned conventions, which `/learned` lists and `/rollback <id>` removes. Each rule is stored whole: wrapped lines, nested items, code blocks, prose and numbered items are kept, and the headings above a rule are put in front of it. Frontmatter, comments, empty blocks and headings with nothing under them are not imported, and the receipt lists each one, next to duplicates, oversized entries and entries that hold a secret. `/import status` shows both sources.
