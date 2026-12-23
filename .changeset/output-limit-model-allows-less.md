---
"@omega/core": patch
---

Fixed: `omega chat "..."` works on a Chat Completions model that allows fewer output tokens than Omega's own limit of 65,536, such as `qwen-max` or Sarvam's models. The provider refused every message ("max_tokens is too large"). Omega now sends such a message once more with the limit the provider states, and starts with that limit for the rest of the session.

Upgrade: nothing to do. A limit you set yourself with `maxOutputTokens` is never changed, and the provider's refusal of it is still shown.
