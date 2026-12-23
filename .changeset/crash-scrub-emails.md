---
"@omega/cli": patch
---

Fixed: crash reports scrub email addresses in linear time, so a long run of letters in an error message no longer stalls the scrubber, and each of several addresses written back to back (such as `a@b.com%2Cc@d.org`) is still redacted.
