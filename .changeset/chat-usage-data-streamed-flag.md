---
"@omega/cli": patch
---

Fixed: usage data from line and JSON chat now says only whether a reply was streamed. Every field of the usage data now has a declared kind (yes or no, a number, a name from Omega's own lists, or a fixed shape such as a version), and a value of another kind is dropped. Events that an older version left in the offline queue pass the same check before they are sent.
