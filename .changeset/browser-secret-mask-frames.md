---
"@omega/browser-tools-provider": minor
---

Fixed: screenshot masking after `browser_type_secret` is hardened. The provider finds the elements to mask without handing remembered values to the page, and masks only in frames of the origin a value was typed on. When a frame of another origin shows a typed value, the result carries no screenshot and `screenshotMediaOmissionReason` is the new value `"secret_outside_origin"`.

Upgrade: nothing to change for most callers. Code that switches over `screenshotMediaOmissionReason` should handle `"secret_outside_origin"`, a screenshot the provider withheld.
