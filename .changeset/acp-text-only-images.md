---
"@omega/agent-server": patch
"@omega/core": patch
---

Fixed: an image attached in an ACP editor no longer breaks the session when the model reads only text. For a model Omega knows to be text-only (`gpt-oss` on Groq, OpenRouter, Cerebras and Baseten), the image is dropped with one notice and the session goes on. When any other model refuses the image, the image is removed from the session, the error says so, and the next prompt works again. When a request with images is refused and the error does not name the cause, the images stay; they are removed if the next request with them is refused too. A refused request is not sent a second time. In `@omega/core`, `createProviderFromModel` no longer lists `image` in `supports` for these text-only models, and `withModelFallback` lists what its first model supports.

Upgrade: nothing to change for text. A run through `@omega/core` that sends an image to one of these `gpt-oss` models now stops before the call with "does not support required modalities: image", where the provider refused it before. The same happens to a `withModelFallback` chain that starts with one of them. A chain that starts with a model that reads images still sends the image to it, as before; a fallback that cannot read the image is now passed over, and when no other is left, the first model's error is thrown.
