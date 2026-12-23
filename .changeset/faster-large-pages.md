---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: reading very large pages is faster. Large web pages, search result pages and long commands are now read once from start to end, so the time grows in step with their length. The text of a page, the search results and the questions an approval asks stay the same.

Upgrade: nothing to change. No export or option of `@omega/core` changes.
