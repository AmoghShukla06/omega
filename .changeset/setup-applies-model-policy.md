---
"@omega/cli": patch
---

Fixed: provider setup inside the full-screen chat now applies the admin's model policy. Setup picks the provider's default model (or the model a local server has installed), and it saved and used that model without checking the `models.allowlist` and `models.denylist` in managed settings, which `/model` and chat startup already enforce. A model the policy does not allow is now refused with the policy's reason, and so is any setup while the managed settings file cannot be read. A refused setup saves nothing, and the session stays on the model it was using.
