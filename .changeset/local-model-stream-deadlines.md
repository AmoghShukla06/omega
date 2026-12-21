---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: local model providers now use a longer default deadline while loading and streaming, and chat configuration can override the first-byte and stream-idle limits.

Added: the chat-completions, responses and Anthropic messages provider options take optional `firstByteTimeoutMs` and `streamIdleTimeoutMs` fields.

Upgrade: nothing to change. Both new options are optional; existing callers keep working as before, and a provider without them uses its default deadlines.
