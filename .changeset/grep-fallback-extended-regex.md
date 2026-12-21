---
"@omega/core": patch
---

Fixed: on a machine without ripgrep, the `grep` tool now reads patterns the way ripgrep does. `a|b` finds either word instead of nothing, and `call\(` matches a literal parenthesis instead of failing with "Unmatched ( or \(". A search that fails, for example on an invalid pattern, now returns an `error` that says so, so it no longer looks like a search that found nothing. A pattern with Perl-only syntax such as `\d` now carries a note saying grep cannot read it and to use `[0-9]`.
