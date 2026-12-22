---
"@omega/core": patch
---

Fixed: `file_read` of a source file too large for one read, called with no `offset`, `limit` or `charOffset`, now returns the file's outline (its top-level lines with their line numbers, or its headings for Markdown, at most 8,000 characters) with `outline: true`, instead of the first 40,000 characters, which were mostly imports and stayed in every later prompt of the turn. The model then reads the range it needs with `offset` and `limit`. Prose, data, files that fit, a file with almost nothing at its top level (one big class) and a read with a small `maxChars` are read as before. The `shell` tool's `timeoutMs` now says its default and that a typecheck, test suite or build in a large repository can take several minutes.
