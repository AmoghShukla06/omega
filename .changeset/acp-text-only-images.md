---
"@omega/agent-server": patch
"@omega/core": patch
---

Fixed: an image attached in an ACP editor no longer breaks the session when the model reads only text. For a model Omega knows to be text-only (`gpt-oss` on Groq, OpenRouter, Cerebras and Baseten), the image is dropped with one notice and the session goes on. When any other model refuses a request that carries an image, the error now says that the image was removed from the session, and the next prompt works again; the refused request is not sent a second time. In `@omega/core`, `createProviderFromModel` no longer lists `image` in `supports` for these text-only models.

Upgrade: nothing to change for text. A run through `@omega/core` that sends an image to one of these `gpt-oss` models now stops before the call with "does not support required modalities: image", where the provider refused it before.
