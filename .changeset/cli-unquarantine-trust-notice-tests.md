---
"@omega/cli": patch
---

Fixed: the directory-trust session-line test now reads the trust notice table from `docs/public-docs/chat/sandbox-and-safety-trust.md`, where the table moved, so it checks the page again instead of failing on the old one. That test and the `memory-masked-notice` and `model-catalog-list` cli tests run again in `pnpm test`; they were skipped as failing on main and now pass. No runtime behaviour changes.
