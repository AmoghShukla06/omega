---
"@omega/core": patch
---

Security: a shell line an agent proposes that would create or change a deployment now needs approval however it reaches `omega deploy`: through any runner and its options (`pnpm -s omega`, `direnv exec . omega`, `node --no-warnings omega.mjs`), and when a glob, brace or expansion spells the launcher or the subcommand (`pnpm omega d?ploy --yes`, `O=omega; pnpm $O deploy --yes`), including bracket classes (`d[[:alpha:]]ploy`), extglob groups (`d@(e)ploy`), a runner's `--` (`npm run omega -- deploy`), the build's `dist/index.js`, values the line assigns (`c='omega d?ploy --yes'; $c`) or loops over, and a word another program runs as a script, quotes and all (`npm pkg set scripts.x='omega dep""loy --yes'`, `vim -c '!omega …'`). The agent's `--yes` is not the operator's consent. Read-only forms such as `omega deploy status`, and loops over plain words (`for t in unit e2e; do pytest tests/$t; done`), still run without a prompt.
