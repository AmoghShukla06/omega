---
"@omega/core": patch
---

Fixed: a run no longer fails when `withModelFallbacks` or `modelRouter` passes a request on to a provider that refuses output caps, such as a ChatGPT login. With a token budget controller (`pidBudgetController`, which `omega chat -p` also uses), the controller's default output cap was sent to that provider, which could only refuse it. The default cap is now left out when any provider in the chain refuses caps. A cap you set yourself is still sent, and a spend budget that blocks (the default) still limits every call.
