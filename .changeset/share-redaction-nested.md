---
"@omega/core": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: a public run share now masks secrets nested under sensitive field names at any depth, and names for key material count as sensitive. A share served after upgrading is masked again on read.
