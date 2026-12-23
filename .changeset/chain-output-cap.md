---
"@omega/core": patch
---

Fixed: with a token budget controller (`pidBudgetController`, which `omega chat -p` also uses), a chain made with `withModelFallback` keeps the controller's default output cap when one of its providers does not say whether it accepts a cap. Before, that provider made the whole chain count as refusing caps, so the default cap was left out for all of them.

A chain made with `createProviderFailover` now leaves that default cap out when one of its providers refuses capped requests, such as a ChatGPT login. Before, that provider got a request it could only refuse. A cap you set yourself is still sent, and a spend budget that blocks (the default) still limits every call.
