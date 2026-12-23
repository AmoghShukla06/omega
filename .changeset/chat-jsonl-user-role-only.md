---
"@omega/cli": patch
---

Changed: `omega chat --input-format jsonl` now refuses a line whose `role` is not `user`, with `OMEGA_INPUT_JSONL_INVALID` and exit code 2. It used to send an `assistant` or `system` line to the model as if the user had written it. To go on from an earlier conversation, use `--session` or `--continue`.
