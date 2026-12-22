---
"@omega/core": patch
---

Fixed: `modelRetry.resendStreamCutAfterOutput` on `OmegaRuntime` now resends a mid-stream transport cut after output on a provider with the default retry wrapper (such as `chatCompletionsModel`), which had ruled the cut final at its first attempt. Spent inner retries, other final errors and every resend veto still stop the resend. The durable journal record of a failed tool result supplied by a `beforeTool` middleware hook now masks known credential values in its error text.
