---
"@omega/cli": patch
---

Fixed: a turn that fails in `omega web` says what went wrong and which setting to change, such as `OMEGA_MODEL_API_KEY` for a refused key or `OMEGA_MODEL_BASE_URL` for an endpoint that cannot be reached. The page used to show the provider's raw reply or only `fetch failed`. Failed turns are now in the Traces tab and `GET /api/traces`, with an `error`. A failure of the model endpoint is answered with 502, 503, 504 or 429 instead of 500, and `POST /api/chat/stream` answers a turn that fails before its first text with that status instead of a 200 stream.
