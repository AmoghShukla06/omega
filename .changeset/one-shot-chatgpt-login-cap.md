---
"@omega/core": patch
---

Fixed: one-shot runs such as `omega chat -p` now work with a ChatGPT login. The token budget controller these runs use put an output cap on every request, and the ChatGPT route refuses capped requests, so each run ended before its first request was sent. The controller now leaves its built-in cap out on a route that declares `honorsMaxOutputTokens: false`. A cap you choose, with `--max-output-tokens`, `OMEGA_MAX_OUTPUT_TOKENS` or `modelSettings`, is still refused there.
