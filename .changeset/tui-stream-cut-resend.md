---
"@omega/cli": patch
---

Fixed: in the full-screen chat, a reply whose connection dropped partway through no longer leaves the half-shown answer on screen followed by a failed turn. The chat sends the reply once more and the new reply replaces the partial one, with a one-line notice that the connection dropped. If the cut reply had already started a tool call, its tool card is marked as not run, and any text shown above that card stays on screen. A reply is sent again at most once, never when retries are off (`--max-retries 0` or `OMEGA_MODEL_RETRY=off`), and never when Omega cannot tell that a resend is safe (provider-side tools, a remote MCP approval, a request marked non-idempotent, or a provider whose sent request Omega cannot read).
