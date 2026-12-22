---
"@omega/cli": patch
---

Fixed: the certificate-setup hint that terminal chat shows for a provider whose TLS certificate cannot be verified now matches the error text with the RegExp method captured when the CLI loads, so code that replaces `RegExp.prototype.test` later in the process cannot decide whether the hint is shown. The hint and the errors it recognises are unchanged.
