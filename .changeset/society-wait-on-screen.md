---
"@omega/cli": patch
---

Fixed: in the full-screen `omega chat`, a society's model call refused with a rate limit is sent again up to 6 times when no `--max-retries` or saved `maxRetries` is set, as in line mode; it was 3, so a large society could lose a team's plan. While calls wait, a line says how many, why, and when the next one is sent (`↻ 3 society calls waiting · rate limited, next try in 4s`); before, the screen showed nothing about the wait.
