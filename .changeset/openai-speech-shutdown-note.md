---
"@omega/core": patch
---

Changed: when OpenAI's own API refuses a speech request for `gpt-4o-mini-tts`, `tts-1` or `tts-1-hd`, the error from `createOmegaOpenAISpeechProvider` now also says that OpenAI stops serving that model on 2027-01-06, and what to use instead. The status and OpenAI's reply stay in the message, and other servers, models and errors are unchanged.

Upgrade: if you turn text into speech through `https://api.openai.com/v1`, move before 2027-01-06. `gpt-4o-mini-tts` is the default `speechModel`, and OpenAI's replacement works only on its Realtime API, which this provider does not use. Set `baseUrl` and `speechModel` to another OpenAI-compatible speech server, or use `createOmegaGoogleSpeechProvider`. `omega serve` and `omega speech-provider` take the same two settings as `--speech-base-url` and `--speech-model`.
