---
"@omega/browser-tools-provider": minor
---

Fixed: a screenshot taken after `browser_type_secret` is checked again once it is captured. When a frame navigated, reloaded, appeared or went away between reading the page and taking the pixels, the pixels are dropped and the page is read, masked and captured once more; a page that changes again gives a result with no screenshot and the new `screenshotMediaOmissionReason` value `"page_changed"`. A frame whose elements could not be marked, or lost their marks before the check, gives the same result without a second capture, so its unmasked pixels are never returned. A frame that moves to another page while it is read is read again instead of being reported as `"secret_outside_origin"`. Text a page never draws (a hidden `script`, `noscript` or `template`) no longer withholds a screenshot, and pages with many elements are read faster.

Upgrade: nothing to change for most callers. Code that switches over `screenshotMediaOmissionReason` should handle `"page_changed"`, a screenshot the provider withheld because the page kept changing, or could not be masked.
