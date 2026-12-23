---
"@omega/agent-server": patch
---

Fixed: `bundleProject`, which `omega deploy` uses, keeps a folder named `constructor`, `toString` or like another property every JavaScript object has. It left such a folder out of the bundle and gave no usable reason.
