---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: reading very large pages is faster. Large web pages and search result pages are now read once from start to end, so the time grows in step with their length, and several checks of a long command take much less time. The text of a page, the search results and the questions an approval asks stay the same.

Upgrade: nothing to change. No export or option of `@omega/core` changes.
