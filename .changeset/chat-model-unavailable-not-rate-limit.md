---
"@omega/cli": patch
---

Fixed: in `omega chat`, a provider answer that says the account cannot use the model (`model_not_found`, "the model is not supported", "not entitled") is no longer called a rate limit, even when it comes back as HTTP 503. Chat no longer retries it or tells you to wait a minute. A one-shot run names the model and says to pick another one or check the account's plan; the full-screen chat says "this model is not available on your account" and still fails over to another configured provider when one is set. A proxy that answers `auth_unavailable` while its credential pool cools down is still retried. An answer about a feature the model lacks, such as "Image input for this model is not supported", is not treated this way.
