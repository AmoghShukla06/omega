---
"@omega/cli": patch
---

Fixed: the directory-trust session-line test now reads the trust notice table from `docs/public-docs/chat/sandbox-and-safety-trust.md`, where the table moved, so it checks the page again instead of failing on the old one. The fresh-install `omega models` test now checks the Anthropic and Google default models from the vendor table instead of model ids that are no longer the defaults. Those tests and the `memory-masked-notice` cli test run again in `pnpm test`; they were skipped as failing on main and now pass. No runtime behaviour changes.
