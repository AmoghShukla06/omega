---
"@omega/cli": patch
---

Fixed: the retry of a refused model request (such as a 429) now follows the retry count you set. `omega run --backend <vendor>` takes `--max-retries <n>` and `omega society run` applies the saved `maxRetries`, with or without `--model`; both used 6 retries whatever was set, and `0` now turns the retry off. A value that is not a number from 0 up, or `--max-retries` without `--backend`, is refused with exit code 2. The `gateway` backend, in `omega chat` too, now sends at most `1 + maxRetries` requests: it had a second layer of 6 retries underneath that ignored the setting (the default is still 6). A vendor backend that `AGENTCC_API_KEY` serves, in `omega chat` too, follows the count as well instead of always using 3 retries. What is sent again without a setting does not change. `--max-output-tokens` no longer adds a second retry layer either.
