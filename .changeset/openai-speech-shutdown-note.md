---
"@omega/core": patch
---

Changed: when OpenAI's own API refuses a speech request for `gpt-4o-mini-tts`, `tts-1` or `tts-1-hd`, the error from `createOmegaOpenAISpeechProvider` now also says that OpenAI stops serving that model on 2027-01-06, and what to use instead. The note is added to a 400, 404 or 410, whatever its cause, because OpenAI does not say which status a retired model gets. The status and OpenAI's reply stay first in the message. Other servers, models and statuses are unchanged.

Upgrade: if you turn text into speech through `https://api.openai.com/v1`, move before 2027-01-06. `gpt-4o-mini-tts` is the default `speechModel`, and OpenAI's replacement works only on its Realtime API, which this provider does not use. Set `baseUrl` and `speechModel` to another OpenAI-compatible speech server, or use `createOmegaGoogleSpeechProvider`. `omega web` reads the same two settings from `OMEGA_SPEECH_BASE_URL` and `OMEGA_SPEECH_MODEL`, and `omega speech-provider check` also takes them as `--speech-base-url` and `--speech-model`.
