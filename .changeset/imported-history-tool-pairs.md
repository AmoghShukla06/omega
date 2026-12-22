---
"@omega/core": minor
"@omega/model-provider-adapter": minor
---

Fixed: a run that continues imported history, or resumes a pending tool turn, no longer fails at the provider because a tool call or tool result in that history lost its partner. The model request leaves out a tool result with no earlier call, and answers a tool call with no result with a note that none was recorded and the call may or may not have run. The run's own transcript and `RunOutput.messages` keep the history as you passed it.

`ModelProvider.holdsConversation` says that a provider continues a conversation its server stores, so the runtime also sends a tool result whose call only the server holds. The OpenAI Responses provider sets it when `conversation` is set, and `createOmegaModelProviderAdapter`, `withModelResponseCache` and `withSemanticResponseCache` forward it.

Upgrade: nothing to change for the built-in providers. If your own `ModelProvider` continues a conversation its server stores, set `holdsConversation: true` on it, and forward the field in your own wrappers.
