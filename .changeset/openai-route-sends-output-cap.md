---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: `omega chat --model openai/<model>` works again. Every message on that route was refused before it was sent, with "configured for an endpoint that does not support provider-side maxOutputTokens", while `--model openai:<model>` and `--backend openai` worked with the same key. The model registry now states that the OpenAI Responses API takes an output cap. The ChatGPT-account (Codex) endpoint, which refuses the field, is unchanged.

Upgrade: no code change is needed. In `@omega/core`, a route on the `responses` transport now resolves `honorsMaxOutputTokens` to `yes` with the source `transport`, where it was `unknown`, unless its endpoint says `no`.
