---
"@omega/core": patch
---

Security: a shell line an agent proposes that would create or change a deployment now needs approval however it reaches `omega deploy`: through any runner and its options (`pnpm -s omega`, `direnv exec . omega`, `node --no-warnings omega.mjs`), and when a glob, brace or expansion spells the launcher or the subcommand (`pnpm omega d?ploy --yes`, `O=omega; pnpm $O deploy --yes`). The agent's `--yes` is not the operator's consent. Read-only forms such as `omega deploy status` still run without a prompt.
